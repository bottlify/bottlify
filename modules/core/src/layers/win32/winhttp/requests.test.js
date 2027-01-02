/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { createWinhttpFunctions } from './functions.js';
import { STATUS } from './requests.js';

const ASYNC = 0x10000000;
const SECURE = 0x00800000;
const ALL = 0xffffffff;
const CONTEXT = 0x77;
const [CALLBACK, TEXT, BUFFER, LENGTH] = [0x401000, 0x1000, 0x4000, 0x6000];
const CANNOT_CONNECT = 12029;
const WRONG_STATE = 12019;
const [QUERY_STATUS, QUERY_RAW, QUERY_CUSTOM] = [19, 22, 0xffff];
const QUERY_NUMBER = 0x20000000;
/** WINHTTP_OPTION_*. */
const [OPTION_URL, OPTION_DISABLED, OPTION_REDIRECTS] = [34, 63, 88];
/** Where a body lies on its way out. */
const run = await trackedRun();
after(()=>run.close());
const NAMES = Object.fromEntries(Object.entries(STATUS).map(([name, bit])=>[bit, name]));

/** What the program's callback was told, and its bytes as they stood.
 * @typedef {{ handle: number, context: number, status: string, info: any, on: string }} Told */

/**
 * @param {((request: any) => Promise<any>) | null} transport
 * @param {{ flags?: number, callback?: boolean, on?: (told: Told) => void }} [how]
 *     `on`: what the program does in its callback
 */
function setup(transport, { flags = 0, callback = true, on } = {}){
    const memory = new Uint8Array(0x20000);
    const view = new DataView(memory.buffer);
    const guest = Object.assign(guestOver(memory), { run });
    /** @type {number[]} */
    const errors = [];
    /** @type {string[]} */
    const said = [];
    /** @type {Told[]} */
    const told = [];
    let next = 0x8000;
    let queue = Promise.resolve();
    /** @param {number} at @param {number} length */
    const text = (at, length)=>new TextDecoder('utf-16le').decode(memory.subarray(at, at + length))
        .replace(/\0$/, '');
    const fns = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        createWinhttpFunctions({ guest, setLastError: code=>errors.push(code),
            divergence: api=>void said.push(api), request: transport,
            callerThread: ()=>'caller', answering: (_, work)=>work(),
            heap: { allocate: bytes=>(next += bytes + 16) - bytes - 16, free: ()=>{} },
            serviceThread: ()=>({ run: job=>{
                queue = queue.then(()=>job('worker'));
            } }),
            callGuest: async({ args: [handle, context, status, at, length], thread })=>{
                const name = NAMES[status] ?? String(status);
                const info = at === 0 ? null : name === 'READ_COMPLETE' ? { at, length }
                    : name === 'REQUEST_ERROR' ? [0, 4].map(by=>view.getUint32(at + by, true))
                        : /RESOLV|CONNECT|REDIRECT/.test(name) ? text(at, length)
                            : view.getUint32(at, true);
                const one = { handle, context, status: name, info, on: thread };
                told.push(one);
                on?.(one);
                return 0;
            } }));
    /** @param {string} name @param {number[]} args */
    const call = (name, ...args)=>fns[`WinHttp${name}`].handler(args);
    /** @param {string} value @param {number} [at] */
    const put = (value, at = TEXT)=>{
        guest.setText(at, value, true);
        return at;
    };
    const session = call('Open', put('agent/1'), 0, 0, 0, flags);
    callback && assert.equal(call('SetStatusCallback', session, CALLBACK, ALL, 0), 0);
    return { call, put, view, memory, errors, said, told, session, text,
        statuses: ()=>told.map(({ status })=>status), last: ()=>errors.at(-1),
        /** Until the callbacks owed have been made. */
        idle: async()=>{
            for (let quiet = 0; quiet < 20; quiet++)
            {
                await new Promise(resolve=>setImmediate(resolve));
            }
        },
        /** A request of a server. @param {string} verb @param {string} path @param {number} [of] */
        async request(verb, path, of = 0){
            const connection = await call('Connect', session, put('server.test'), 0, 0);
            const object = put(path, TEXT + 0x200);
            return await call('OpenRequest', connection, put(verb), object, 0, 0, 0, of);
        },
        /** A header of the response, as text. @param {number} request @param {number} level
         * @param {string} [name] */
        header(request, level, name){
            view.setUint32(LENGTH, 0x800, true);
            const asked = name ? put(name) : 0;
            const got = call('QueryHeaders', request, level, asked, BUFFER, LENGTH, 0);
            return got === 0 ? null : text(BUFFER, view.getUint32(LENGTH, true));
        } };
}

const body = (/** @type {string} */ value)=>new TextEncoder().encode(value);
const answering = (/** @type {any} */ reply)=>{
    /** @type {any[]} */
    const asked = [];
    return { asked, transport: async(/** @type {any} */ request)=>{
        asked.push({ ...request, body: request.body && Uint8Array.from(request.body) });
        return typeof reply === 'function' ? reply(request) : reply;
    } };
};

const WAY = ['RESOLVING_NAME', 'NAME_RESOLVED', 'CONNECTING', 'CONNECTED', 'SENDING_REQUEST',
    'REQUEST_SENT'];
const ANSWER = ['RECEIVING_RESPONSE', 'RESPONSE_RECEIVED'];

test('a synchronous session waits for each step, and its thread is called back in between',
    async()=>{
        const { asked, transport } = answering({ status: 200, statusText: 'OK',
            headers: { 'Content-Type': 'text/plain', Etag: 'x' }, body: body('hello world') });
        const s = setup(transport);
        const request = await s.request('GET', 'a?b=1');
        assert.equal(await s.call('SendRequest', request, s.put('X-One: 1\r\nX-Two: 2'), ALL, 0, 0,
            0, CONTEXT), 1);
        assert.equal(s.last(), 0);
        assert.deepEqual(s.statuses(), ['HANDLE_CREATED', 'HANDLE_CREATED', ...WAY]);
        assert.deepEqual(asked, [{ method: 'GET', url: 'http://server.test/a?b=1', body: null,
            headers: { 'User-Agent': 'agent/1', 'X-One': '1', 'X-Two': '2' } }]);

        assert.equal(s.call('ReadData', request, BUFFER, 4, LENGTH), 0);
        assert.equal(s.last(), WRONG_STATE, 'nothing to read before the response is asked for');
        assert.equal(await s.call('ReceiveResponse', request, 0), 1);
        assert.deepEqual(s.statuses().slice(-2), ANSWER);
        assert.ok(s.told.every(({ on })=>on === 'caller'));
        assert.ok(s.told.slice(2).every(({ context, handle })=>context === CONTEXT
            && handle === request));

        assert.equal(s.header(request, QUERY_STATUS), '200');
        s.view.setUint32(LENGTH, 4, true);
        assert.equal(s.call('QueryHeaders', request, QUERY_STATUS | QUERY_NUMBER, 0, BUFFER,
            LENGTH, 0), 1);
        assert.equal(s.view.getUint32(BUFFER, true), 200);
        assert.equal(s.header(request, QUERY_CUSTOM, 'ETag'), 'x');
        assert.equal(s.header(request, QUERY_CUSTOM, 'missing'), null);
        assert.equal(s.last(), 12150);
        assert.match(s.header(request, QUERY_RAW) ?? '', /content-type: text\/plain\r\n/);
        s.view.setUint32(LENGTH, 4, true);
        assert.equal(s.call('QueryHeaders', request, 20, 0, BUFFER, LENGTH, 0), 0);
        assert.deepEqual([s.last(), s.view.getUint32(LENGTH, true)], [122, 6], 'with its end');

        // The body by parts, what is left told before each.
        let got = '';
        for (;;)
        {
            assert.equal(s.call('QueryDataAvailable', request, LENGTH), 1);
            const left = s.view.getUint32(LENGTH, true);
            if (left === 0)
            {
                break;
            }
            assert.equal(left, 11 - got.length);
            assert.equal(s.call('ReadData', request, BUFFER, 4, LENGTH), 1);
            got += new TextDecoder().decode(s.memory.subarray(BUFFER, BUFFER
                + s.view.getUint32(LENGTH, true)));
        }
        assert.equal(got, 'hello world');
    });

test('an asynchronous session answers at once, and its own thread tells each end in its order',
    async()=>{
        const { asked, transport } = answering({ status: 200, body: body('abcdef') });
        /** @type {any} */
        let s;
        let request = 0;
        // As a program goes: each next step asked for where the one before is told over.
        const on = (/** @type {Told} */ { status, info })=>{
            const next = /** @type {Record<string, () => number>} */ ({
                SENDREQUEST_COMPLETE: ()=>s.call('ReceiveResponse', request, 0),
                HEADERS_AVAILABLE: ()=>s.call('QueryDataAvailable', request, 0),
                DATA_AVAILABLE: ()=>s.call('ReadData', request, BUFFER, info, 0),
                READ_COMPLETE: ()=>s.call('CloseHandle', request) })[status];
            next && assert.equal(next(), 1, status);
        };
        s = setup(transport, { flags: ASYNC, on });
        request = await s.request('GET', '/');
        s.told.length = 0;
        assert.equal(s.call('SendRequest', request, 0, 0, 0, 0, 0, CONTEXT), 1);
        assert.deepEqual(s.told, [], 'nothing is told within the call');
        await s.idle();
        assert.deepEqual(s.statuses(), [...WAY, 'SENDREQUEST_COMPLETE', ...ANSWER,
            'HEADERS_AVAILABLE', 'DATA_AVAILABLE', 'READ_COMPLETE', 'HANDLE_CLOSING']);
        assert.ok(s.told.every((/** @type {Told} */ { on: where, context })=>where === 'worker'
            && context === CONTEXT));
        assert.deepEqual(s.told.at(-2)?.info, { at: BUFFER, length: 6 });
        assert.equal(new TextDecoder().decode(s.memory.subarray(BUFFER, BUFFER + 6)), 'abcdef');
        assert.equal(asked.length, 1);
    });

test('a server that is not reached fails the send: an error of the call, or told of', async()=>{
    for (const flags of [0, ASYNC])
    {
        const s = setup(async()=>{
            throw new Error('refused');
        }, { flags });
        const request = await s.request('GET', '/');
        const answer = await s.call('SendRequest', request, 0, 0, 0, 0, 0, 0);
        await s.idle();
        assert.equal(answer, flags === ASYNC ? 1 : 0);
        flags === ASYNC ? assert.deepEqual(s.told.at(-1), { handle: request, context: 0,
            status: 'REQUEST_ERROR', info: [5, CANNOT_CONNECT], on: 'worker' })
            : assert.equal(s.last(), CANNOT_CONNECT);
        assert.ok(!s.statuses().includes('CONNECTED'));
        assert.equal(s.call('ReceiveResponse', request, 0), 0);
        assert.equal(s.last(), WRONG_STATE);
        assert.deepEqual(s.said, ['WinHTTP'], 'and is said');
    }
});

test('with no network at all a send fails at once, on either kind of session', async()=>{
    for (const flags of [0, ASYNC])
    {
        const s = setup(null, { flags });
        const request = await s.request('GET', '/');
        assert.equal(s.call('SendRequest', request, 0, 0, 0, 0, 0, 0), 0);
        assert.equal(s.last(), CANNOT_CONNECT);
        assert.deepEqual(s.said, ['WinHttpSendRequest']);
    }
});

test('a body comes with the send or by parts after it, and goes out whole', async()=>{
    const { asked, transport } = answering({ status: 204 });
    for (const flags of [0, ASYNC])
    {
        const s = setup(transport, { flags });
        asked.length = 0;
        const request = await s.request('POST', '/up');
        s.memory.set(body('onetwothree'), BUFFER);
        await s.call('SendRequest', request, 0, 0, BUFFER, 3, 11, 0);
        await s.idle();
        assert.equal(asked.length, 0, 'there is more to come');
        for (const [at, length] of [[3, 3], [6, 5]])
        {
            assert.equal(s.call('WriteData', request, BUFFER + at, length, LENGTH), 1);
            assert.equal(s.view.getUint32(LENGTH, true), length);
        }
        assert.equal(await s.call('ReceiveResponse', request, 0), 1);
        await s.idle();
        assert.equal(new TextDecoder().decode(asked[0].body), 'onetwothree');
        assert.equal(s.statuses().filter(name=>name === 'WRITE_COMPLETE').length,
            flags === ASYNC ? 2 : 0);
        assert.equal(s.header(request, QUERY_STATUS), '204');

        // And all of it at once.
        const whole = await s.request('PUT', '/up');
        s.memory.set(body('onetwothree'), BUFFER);
        await s.call('SendRequest', whole, 0, 0, BUFFER, 6, 6, 0);
        await s.idle();
        assert.equal(new TextDecoder().decode(asked[1].body), 'onetwo');
    }
});

test('a redirect is followed and told of, and the request is for where it led', async()=>{
    const { asked, transport } = answering((/** @type {any} */ { url })=>(url.endsWith('/old')
        ? { status: 302, headers: { Location: '/new', 'Set-Cookie': 'id=7; path=/' } }
        : { status: 200, body: body('there') }));
    const s = setup(transport);
    const request = await s.request('POST', '/old');
    s.memory.set(body('form'), BUFFER);
    await s.call('SendRequest', request, s.put('Content-Type: text/plain'), ALL, BUFFER, 4, 4, 0);
    s.told.length = 0;
    assert.equal(await s.call('ReceiveResponse', request, 0), 1);
    assert.deepEqual(s.statuses(), [...ANSWER, 'REDIRECT', 'SENDING_REQUEST', 'REQUEST_SENT',
        ...ANSWER], 'the server is known already');
    assert.equal(s.told[2].info, 'http://server.test/new');
    assert.deepEqual(asked.map(({ method, url })=>`${method} ${url}`),
        ['POST http://server.test/old', 'GET http://server.test/new']);
    assert.deepEqual([asked[1].body, asked[1].headers],
        [null, { 'User-Agent': 'agent/1', Cookie: 'id=7' }]);
    s.view.setUint32(LENGTH, 0x200, true);
    assert.equal(s.call('QueryOption', request, OPTION_URL, BUFFER, LENGTH), 1);
    assert.equal(s.text(BUFFER, s.view.getUint32(LENGTH, true)), 'http://server.test/new');
});

test('a redirect is the answer where it is not followed, and too many are an error', async()=>{
    const loop = answering({ status: 301, headers: { location: 'http://server.test/again' } });
    /** @param {number} option @param {number} value @param {number} [of] */
    const received = async(option, value, of = 0)=>{
        const s = setup(loop.transport);
        const request = await s.request('GET', '/', of);
        s.view.setUint32(BUFFER, value, true);
        option && assert.equal(s.call('SetOption', request, option, BUFFER, 4), 1);
        await s.call('SendRequest', request, 0, 0, 0, 0, 0, 0);
        const answer = await s.call('ReceiveResponse', request, 0);
        return answer === 1 ? s.header(request, QUERY_STATUS) : s.last();
    };
    assert.equal(await received(OPTION_DISABLED, 2), '301');
    assert.equal(await received(OPTION_REDIRECTS, 0), '301', 'never');
    assert.equal(await received(0, 0, SECURE), '301', 'from https to http, as the policy is');
    loop.asked.length = 0;
    assert.equal(await received(0, 0), 12156);
    assert.equal(loop.asked.length, 11, 'ten of them are followed');
});

test('a request that takes longer than its times is over, and its body is the transport\'s yet',
    async t=>{
        t.mock.timers.enable({ apis: ['setTimeout'] });
        /** @type {(reply: any) => void} */
        let answer = ()=>{};
        const s = setup(()=>new Promise(resolve=>{
            answer = resolve;
        }));
        const request = await s.request('GET', '/');
        assert.equal(s.call('SetTimeouts', request, 0, 100, 200, 300), 1);
        const sent = s.call('SendRequest', request, 0, 0, 0, 0, 0, 0);
        await s.idle();
        t.mock.timers.tick(100 + 200 + 90_000 - 1);
        await s.idle();
        assert.notEqual(s.last(), 12002);
        t.mock.timers.tick(1);
        assert.equal(await sent, 0);
        assert.equal(s.last(), 12002);
        answer({ status: 200 });
        await s.idle();
    });

test('a handle closed while its request is out ends it, told of before the handle\'s end',
    async()=>{
        const s = setup(()=>new Promise(()=>{}), { flags: ASYNC });
        const request = await s.request('GET', '/');
        s.call('SendRequest', request, 0, 0, 0, 0, 0, CONTEXT);
        await s.idle();
        assert.equal(s.call('CloseHandle', s.session), 1);
        await s.idle();
        assert.deepEqual(s.told.slice(-4).map(({ status, info, handle })=>[status, info,
            handle === request]), [['REQUEST_ERROR', [5, 12017], true],
            ['HANDLE_CLOSING', request, true], ['HANDLE_CLOSING', s.told.at(-2)?.handle, false],
            ['HANDLE_CLOSING', s.session, false]]);
        assert.equal(s.call('SendRequest', request, 0, 0, 0, 0, 0, 0), 0);
        assert.equal(s.last(), 6);
    });

test('a login goes out, and what a server asks for instead is told', async()=>{
    const { asked, transport } = answering({ status: 401,
        headers: { 'WWW-Authenticate': 'Negotiate, NTLM, Basic realm="a, b"' } });
    const s = setup(transport, { callback: false });
    const request = await s.request('GET', '/');
    assert.equal(s.call('SetCredentials', request, 0, 1, s.put('me'), s.put('pass', TEXT + 64), 0),
        1);
    await s.call('SendRequest', request, 0, 0, 0, 0, 0, 0);
    assert.equal(asked[0].headers.Authorization, `Basic ${btoa('me:pass')}`);
    await s.call('ReceiveResponse', request, 0);
    assert.equal(s.call('QueryAuthSchemes', request, LENGTH, LENGTH + 4, LENGTH + 8), 1);
    assert.deepEqual([0, 4, 8].map(at=>s.view.getUint32(LENGTH + at, true)), [0x13, 0x10, 0]);
});
