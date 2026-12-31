/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { setTimeout as wait } from 'node:timers/promises';
import { serveReplay } from './gl-core-browser.mjs';

/** @param {string} file @param {number} port */
export async function safari(file, port){
    /** @param {string} path @param {any} [body] */
    const command = async(path, body)=>{
        const reply = await fetch(`http://127.0.0.1:${port}/session${path}`, {
            method: body ? 'POST' : 'DELETE', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const { value } = /** @type {any} */ (await reply.json());
        if (!reply.ok)
        {
            throw new Error(value.message);
        }
        return value;
    };
    const { sessionId, capabilities } = await command('', { capabilities: {
        alwaysMatch: { browserName: 'safari' },
    } });
    const id = '/' + sessionId;
    let page = /** @type {Awaited<ReturnType<typeof serveReplay>> | undefined} */ (undefined);
    const close = async()=>{
        page?.close();
        await command(id);
    };
    try
    {
        page = await serveReplay(file, false);
        await command(id + '/url', { url: page.url });
        return { version: capabilities.browserVersion, close,
            run: async(/** @type {string} */ mode)=>{
                const path = id + '/execute/sync';
                await command(path, { script: 'window.run(arguments[0])', args: [mode] });
                for (let i = 0; i < 1200; i++)
                {
                    await wait(250);
                    const reply = await command(path, { script: 'return window.answer', args: [] });
                    if (reply?.error)
                    {
                        throw new Error(reply.error);
                    }
                    if (reply?.result)
                    {
                        return reply.result;
                    }
                }
                throw new Error('Safari replay timed out');
            } };
    }
    catch (e){
        await close();
        throw e;
    }
}
