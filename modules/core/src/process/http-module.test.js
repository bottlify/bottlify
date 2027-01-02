/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { httpOf } from './http-module.js';
import { portableOptions } from './beside.js';
import { createApp } from '../host/create.js';

const sending = { method: 'GET', url: 'http://server.test/', headers: {}, body: null };
/** A module's address, its text in it. @param {string} text */
const moduleOf = text=>`data:text/javascript,${encodeURIComponent(text)}`;

test('a transport is the function given, or what a module named makes, once and when asked',
    async()=>{
        const own = async()=>({ status: 204 });
        assert.equal(httpOf(own), own);
        assert.equal(httpOf(undefined), undefined);
        const module = moduleOf(`globalThis.httpMade = 0;
            export const createHttp = async settings=>{
                globalThis.httpMade++;
                return async({ url })=>({ status: 200,
                    statusText: JSON.stringify(settings) + url });
            };`);
        const http = /** @type {any} */ (httpOf({ module, proxy: '/way', most: 3 }));
        assert.equal(/** @type {any} */ (globalThis).httpMade, undefined, 'not before a request');
        const answers = await Promise.all([http(sending), http(sending)]);
        assert.equal(answers[1].statusText, '{"proxy":"/way","most":3}http://server.test/');
        assert.equal(/** @type {any} */ (globalThis).httpMade, 1);
    });

test('a module that does not load or makes nothing fails each request, saying which', async()=>{
    for (const [text, why] of /** @type {const} */ ([['export {};', /exports no createHttp/],
        ['export const createHttp = ()=>null;', /made no function/],
        ['throw new Error("broken");', /broken/]]))
    {
        const http = /** @type {any} */ (httpOf({ module: moduleOf(text) }));
        await assert.rejects(http(sending), why);
        await assert.rejects(http(sending), why);
    }
});

test('a process in a worker has the module by its address, and a function\'s absence is said',
    async()=>{
        const carried = (/** @type {any} */ http)=>structuredClone(/** @type {any} */ (
            portableOptions(/** @type {any} */ ({ win32: { http } }))).win32.http);
        assert.deepEqual(carried({ module: '/http.js', proxy: '/way' }),
            { module: '/http.js', proxy: '/way' });
        const http = /** @type {any} */ (httpOf(carried(async()=>({ status: 200 }))));
        await assert.rejects(http(sending), /a function, which goes to no worker/);
        assert.equal(carried(undefined), undefined);
    });

test('a start in a worker with a function for http is refused, naming what to give', async()=>{
    await assert.rejects(createApp(/** @type {any} */ ({ host: 'worker',
        executable: new Uint8Array(4), win32: { http: async()=>({ status: 200 }) } })),
    /win32\.http = \{ module \}/);
});
