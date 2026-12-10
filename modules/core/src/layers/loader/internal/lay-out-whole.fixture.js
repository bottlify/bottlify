/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An image laid out whole the plain way, section by section and then relocated: the
 * reference the loader's frame-at-a-time layout (`laidRanges`) is held to.
 */

import { parsePe, relocateImage } from './pe.js';

const PAGE = 0x1000;

/** @param {number} value @param {number} to */
const align = (value, to)=>Math.ceil(value / to) * to;

/**
 * The image `file` holds laid out at `base`, in bytes of the test's own.
 *
 * @param {Uint8Array} file @param {number} base @returns {Uint8Array}
 */
export function layOutWhole(file, base){
    const image = parsePe(file, { wide: true });
    const size = image.sizeOfImage;
    const bytes = new Uint8Array(size);
    const flat = image.sectionAlignment < PAGE;
    bytes.set(file.subarray(0, Math.min(flat ? size : image.sizeOfHeaders, file.length, size)));
    for (const section of image.sections)
    {
        if (section.rawSize === 0 || section.rawOffset === 0)
        {
            continue;
        }
        const source = file.subarray(section.rawOffset, section.rawOffset + section.rawSize);
        const extent = align(section.virtualSize || section.rawSize,
            image.sectionAlignment || PAGE);
        const span = Math.max(0, Math.min(source.length, extent,
            size - section.virtualAddress));
        if (span > 0)
        {
            bytes.set(source.subarray(0, span), section.virtualAddress);
        }
    }
    relocateImage(bytes, image, base);
    return bytes;
}
