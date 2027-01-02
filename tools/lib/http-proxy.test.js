/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { httpProxy } from './http-proxy.mjs';

/** @param {import('node:http').RequestListener} answer @param {import('node:test').TestContext} t */
const serve = async(answer, t)=>{
    const server = createServer(answer);
    await new Promise(done=>server.listen(0, '127.0.0.1', ()=>done(null)));
    t.after(()=>{
        server.closeAllConnections();
        server.close();
    });
    return `http://127.0.0.1:${
        /** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
};

test('a request goes out as the program made it, and its answer comes back whole', async t=>{
    /** @type {any[]} */
    const reached = [];
    const origin = await serve(async(req, res)=>{
        let body = '';
        for await (const part of req)
        {
            body += part;
        }
        reached.push([req.method, req.url, req.headers.cookie, req.headers.referer, body]);
        res.writeHead(302, { 'Location': '/next', 'Set-Cookie': 'id=1' }).end('led');
    }, t);
    const proxy = httpProxy({ at: '/ask', allows: url=>url.pathname !== '/no' });
    const own = await serve((req, res)=>{
        proxy(req, res) || res.writeHead(404).end();
    }, t);
    const ask = (/** @type {string} */ url, path = '/ask')=>fetch(own + path, { method: 'POST',
        body: 'its body', headers: { 'X-Program-Request': encodeURIComponent(JSON.stringify(
            { method: 'PUT', url, headers: { Cookie: 'id=0', Referer: 'http://a/', Host: 'b' } })) } });
    const answer = await ask(`${origin}/in`);
    assert.deepEqual(reached, [['PUT', '/in', 'id=0', 'http://a/', 'its body']]);
    const said = JSON.parse(decodeURIComponent(
        String(answer.headers.get('x-program-response'))));
    assert.deepEqual([answer.status, said.status, said.headers.location, said.headers['set-cookie'],
        await answer.text()], [200, 302, '/next', 'id=1', 'led']);
    assert.equal((await ask(`${origin}/no`)).status, 403);
    assert.equal((await ask('http://127.0.0.1:1/')).status, 502);
    assert.equal((await ask(`${origin}/in`, '/other')).status, 404);
    assert.equal(reached.length, 1);
});
