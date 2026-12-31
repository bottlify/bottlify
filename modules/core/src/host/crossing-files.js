/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bundle's file on its way to the engine's worker, once the browser refused to clone it. A page
 * may give a handle of the origin's file system, which Safari clones to no worker. Then the file
 * goes by its place there, opened again in the worker and read in place, or as the `File` it
 * stands for, whose bytes come through a stream's arrays.
 *
 * cold: once a start.
 */

/** @typedef {import('../bundle-fetch.js').LocalBundle} LocalBundle */

/** The origin's file system: a page that is not secure has none. @returns {Promise<any>} */
const originFiles = async()=>/** @type {any} */ (globalThis.navigator).storage.getDirectory();

/** @param {any} file @param {() => Promise<any>} root @returns {Promise<LocalBundle>} */
async function crossing(file, root){
    // A Blob is cloned by reference anywhere.
    if (typeof file.getFile !== 'function')
    {
        return file;
    }
    /** @type {string[] | null} */
    const opfs = await root().then(found=>found.resolve(file)).catch(()=>null);
    return opfs ? { opfs } : file.getFile();
}

/**
 * A run's options with every bundle's handle in a form that crosses to a worker: the same options
 * where they have none.
 *
 * @template {Record<string, any>} T
 * @param {T} options @param {() => Promise<any>} [root]
 * @returns {Promise<T>}
 */
export async function crossingFiles(options, root = originFiles){
    /** One with a file, and the same where that needs nothing. @param {any} one */
    const crossed = async one=>{
        const file = one?.file ? await crossing(one.file, root) : undefined;
        return file === one?.file ? one : { ...one, file };
    };
    /** @param {any[] | undefined} layers */
    const all = async layers=>{
        const next = layers && await Promise.all(layers.map(crossed));
        return next?.some((one, k)=>one !== layers?.[k]) ? next : layers;
    };
    const { bundle: given, layers: beside } = options;
    const [bundle, below, layers] = await Promise.all([crossed(given), all(given?.layers),
        all(beside)]);
    if (bundle === given && below === given?.layers && layers === beside)
    {
        return options;
    }
    return { ...options, ...layers ? { layers } : {},
        ...bundle ? { bundle: { ...bundle, ...below ? { layers: below } : {} } } : {} };
}

/**
 * Sends a run's options, and where the browser would not clone them once more with their handles
 * in a form it does. It refuses before it hands anything over, so all of it is there to be sent.
 * Apart from its caller, whose functions live as long as the run and would keep the options.
 *
 * @template {Record<string, any>} T, R
 * @param {(options: T) => Promise<R>} send @param {T} options @returns {Promise<R>}
 */
export async function sentAgain(send, options){
    try
    {
        return await send(options);
    }
    catch (e){
        const crossed = /** @type {any} */ (e)?.name === 'DataCloneError'
            ? await crossingFiles(options) : options;
        if (crossed === options)
        {
            throw e;
        }
        return send(crossed);
    }
}
