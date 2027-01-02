/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Median cut in JavaScript: what the crate (`images-rust`) is compared with, in no package. */

/** @typedef {import('../../../media/internal/encoded-image.js').ImageSink} ImageSink */

/** @param {number} count @param {ImageSink} [storage] */
function words(count, storage){
    if (!storage)
    {
        return new Uint32Array(count);
    }
    const bytes = storage.allocate(count * 4);
    return new Uint32Array(bytes.buffer, bytes.byteOffset, count);
}

/**
 * Split the widest colour channel at its median, then average each box.
 * Optionally reserve one transparent entry for alpha below half.
 * @param {Uint8Array} bgra @param {number} count @param {boolean} alpha
 * @param {boolean} [consume] May reorder a private, disposable block of BGRA pixels.
 * @param {ImageSink} [storage]
 * @returns {number[]}
 */
export function medianCut(bgra, count, alpha, consume = false, storage){
    const aligned = bgra.byteOffset % 4 === 0 && bgra.length % 4 === 0;
    // The high byte never enters a channel average. Without alpha filtering
    // the first pass can read even a borrowed image in place.
    const direct = aligned && (consume || !alpha);
    const texels = direct ? new Uint32Array(bgra.buffer, bgra.byteOffset, bgra.length / 4)
        : words(Math.ceil(bgra.length / 4), storage);
    let used = texels.length;
    let transparent = false;
    if (!direct || alpha)
    {
        used = 0;
        for (let i = 0; i < bgra.length; i += 4)
        {
            if (alpha && bgra[i + 3] < 128)
            {
                transparent = true;
                continue;
            }
            texels[used++] = bgra[i + 2] << 16 | bgra[i + 1] << 8 | bgra[i];
        }
    }
    if (!used)
    {
        return transparent ? [0] : [];
    }
    const room = Math.max(1, count - (transparent ? 1 : 0));
    // Cache the range and average once for each box. The first channel in
    // RGB order wins ties, as does the first box in the current order.
    /** @param {Uint32Array} source @param {number} start @param {number} end */
    const describe = (source, start, end)=>{
        let shift = 0;
        let spread = 0;
        let colour = 0xff000000;
        for (let c = 16; c >= 0; c -= 8)
        {
            let low = 255;
            let high = 0;
            let sum = 0;
            for (let i = start; i < end; i++)
            {
                const value = source[i] >>> c & 255;
                low = Math.min(low, value);
                high = Math.max(high, value);
                sum += value;
            }
            colour |= Math.round(sum / (end - start)) << c;
            if (high - low > spread)
            {
                spread = high - low;
                shift = c;
            }
        }
        return { source, start, end, spread, shift, colour: colour >>> 0 };
    };
    const boxes = [describe(texels, 0, used)];
    if (room > 1 && boxes[0].spread)
    {
        // Stable counting sort preserves the order of identical channel
        // values when the median falls inside a group.
        const offsets = words(256, storage);
        // Each live box owns disjoint indices. Split into the same range
        // on the other side, leaving its siblings untouched.
        const sorted = words(used, storage);
        let other = direct && !consume ? null : texels;
        while (boxes.length < room)
        {
            let widest = 0;
            for (let i = 1; i < boxes.length; i++)
            {
                if (boxes[i].spread > boxes[widest].spread)
                {
                    widest = i;
                }
            }
            const { source, start, end, shift, spread } = boxes[widest];
            if (!spread)
            {
                break;
            }
            offsets.fill(0);
            for (let i = start; i < end; i++)
            {
                offsets[source[i] >>> shift & 255]++;
            }
            let at = start;
            for (let i = 0; i < offsets.length; i++)
            {
                const size = offsets[i];
                offsets[i] = at;
                at += size;
            }
            const target = source === sorted ? (other ??= words(used, storage)) : sorted;
            for (let i = start; i < end; i++)
            {
                const value = source[i];
                target[offsets[value >>> shift & 255]++] = value;
            }
            const half = start + Math.floor((end - start) / 2);
            boxes.splice(widest, 1, describe(target, start, half), describe(target, half, end));
        }
    }
    const colours = boxes.map(box=>box.colour);
    if (transparent)
    {
        colours.push(0);
    }
    return colours;
}
