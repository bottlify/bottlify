/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Compression wherever this runs: a browser's `CompressionStream`, or Node's `zlib`.
 *
 * @param {Uint8Array} bytes @param {'deflate-raw'} format @param {boolean} compress
 * @param {Uint8Array | null} [into]  the room the result goes into, chunk by chunk as the
 *     stream answers, rather than an array of its own
 * @returns {Promise<Uint8Array>}
 */
export async function recode(bytes, format, compress, into = null){
    const Stream = compress
        ? globalThis.CompressionStream
        : globalThis.DecompressionStream;
    if (Stream)
    {
        // Written into the stream itself, not through a Blob: WebKit keeps a
        // Blob's bytes in a file of its own on the disk until the Blob is
        // collected (BlobRegistryImpl::createDataSegment), and a bundle read
        // a deflated block at a time grew an iPhone's Safari by gigabytes a
        // run. A view of shared memory is copied, which a stream refuses.
        const stream = new Stream(format);
        const writer = stream.writable.getWriter();
        const part = bytes.buffer instanceof ArrayBuffer ? bytes : bytes.slice();
        // Their failures are the readable side's, read below.
        writer.write(/** @type {any} */ (part)).catch(()=>{});
        writer.close().catch(()=>{});
        if (into === null)
        {
            return new Uint8Array(await new Response(stream.readable).arrayBuffer());
        }
        const reader = stream.readable.getReader();
        let at = 0;
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
        {
            placeInto(into, chunk.value, at);
            at += chunk.value.length;
        }
        return into.subarray(0, at);
    }

    const zlib = await import('node:zlib');
    return new Promise((resolve, reject)=>{
        const done = (/** @type {any} */ error, /** @type {any} */ result)=>{
            if (error)
            {
                reject(error);
                return;
            }
            const out = new Uint8Array(result.buffer, result.byteOffset, result.length);
            resolve(into === null ? out : (placeInto(into, out, 0), into.subarray(0, out.length)));
        };
        if (compress)
        {
            zlib.deflateRaw(bytes, { level: 9 }, done);
        }
        else
        {
            zlib.inflateRaw(bytes, done);
        }
    });
}

/**
 * Inflates a raw deflate stream, on the thread that asks. No browser does it before it returns,
 * so a bundle's block is unpacked as it is fetched, not as it is read.
 *
 * @param {Uint8Array} bytes
 * @param {Uint8Array | null} [into]  the room the bytes go into (a cache's body)
 * @returns {Promise<Uint8Array>}
 */
export const inflateRaw = (bytes, into = null)=>recode(bytes, 'deflate-raw', false, into);

/**
 * A recoded chunk where it goes in the room given, which it may not outgrow.
 *
 * @param {Uint8Array} into @param {Uint8Array} chunk @param {number} at
 */
function placeInto(into, chunk, at){
    if (at + chunk.length > into.length)
    {
        throw new Error('inflate: more bytes than the room given');
    }
    into.set(chunk, at);
}
