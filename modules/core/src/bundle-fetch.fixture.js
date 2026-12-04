/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { placesLength, pour } from './bundle-fetch.js';

/**
 * A test's source of a range's bytes made a `bundle.fetch`: what it answers
 * poured into the places as a stream's one chunk would be, so an answer short
 * or long fails as a network's would.
 *
 * @param {(offset: number, length: number) => Uint8Array | Promise<Uint8Array>} read
 * @returns {import('./bundle-fetch.js').BundleFetch}
 */
export const fromRead = read=>async(offset, places)=>{
    const bytes = await read(offset, placesLength(places));
    await pour(new ReadableStream({ start(controller){
        controller.enqueue(bytes);
        controller.close();
    } }), places);
};

/**
 * A container in memory as a `bundle.fetch`.
 *
 * @param {Uint8Array} container
 */
export const fromBytes = container=>fromRead((offset, length)=>
    container.subarray(offset, offset + length));
