/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The transport of WinINet and WinHTTP (`win32.http`) as a process has it: the embedder's function,
 * or what a module it named makes, loaded on the thread the process runs on and at its first
 * request. A function goes to no worker, so a process in one is told of it where it would have been
 * asked: each request fails to connect, and the loss says why.
 *
 * cold: once a process
 */

/** @typedef {import('../layers/win32/common/http-exchange.js').HttpTransport} HttpTransport */
/** What makes the transport: a module by its address, whose `createHttp` is given the rest.
 * @typedef {{ module: string, [setting: string]: unknown }} HttpModule */

/** In a function's place, for a process in a worker of its own. */
export const LEFT_BEHIND = Object.freeze({ leftBehind: true });
export const NOT_CARRIED = 'win32.http is a function, which goes to no worker: name a module that'
    + ' makes it, win32.http = { module } (docs/core/api.md, Network)';

/** @param {HttpModule} given @returns {Promise<HttpTransport>} */
const made = async({ module, ...settings })=>{
    const { createHttp } = await import(/* @vite-ignore */ module);
    if (typeof createHttp !== 'function')
    {
        throw new Error(`${module} exports no createHttp`);
    }
    const transport = await createHttp(settings);
    if (typeof transport !== 'function')
    {
        throw new Error(`createHttp of ${module} made no function`);
    }
    return transport;
};

/** @param {HttpModule | typeof LEFT_BEHIND} given @returns {HttpTransport} */
const loading = given=>{
    /** @type {Promise<HttpTransport> | null} */
    let transport = null;
    return async request=>{
        transport ??= 'module' in given ? made(given) : Promise.reject(new Error(NOT_CARRIED));
        return (await transport)(request);
    };
};

/**
 * @param {HttpTransport | HttpModule | typeof LEFT_BEHIND | null | undefined} given
 * @returns {HttpTransport | undefined}
 */
export const httpOf = given=>(!given || typeof given === 'function' ? given || undefined
    : loading(given));
