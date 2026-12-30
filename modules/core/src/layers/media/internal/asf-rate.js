/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferPort } from '../../../system/port.js';

/**
 * Some ASF demuxers report the millisecond clock as the video frame rate.
 * Recover the cadence from successive starts of video objects, ignoring
 * pauses in still shots. Only handle fixed-size, unencrypted standard
 * packets with a replicated presentation timestamp. Never request a fetch.
 *
 * @param {import('./film-reading.js').FilmFile} file
 */
export function asfRate(file){
    const limit = Math.min(file.size, 256 * 1024);
    if (limit < 100 || file.missing?.(0, limit)?.length)
    {
        return 0;
    }
    const data = new Uint8Array(limit);
    const view = new DataView(data.buffer);
    let read = 0;
    while (read < limit)
    {
        const n = file.read(read, data.subarray(read));
        if (!(n > 0 && n <= limit - read))
        {
            return 0;
        }
        read += n;
    }
    const { u32: dword } = bufferPort(data);
    const end = dword(16);
    if (dword(0) !== 0x75b22630 || end < 30 || end + 50 > limit || dword(end) !== 0x75b22636)
    {
        return 0;
    }
    let packet = 0;
    let video = 0;
    for (let at = 30; at + 24 <= end;)
    {
        const size = dword(at + 16);
        if (size < 24 || at + size > end)
        {
            return 0;
        }
        if (dword(at) === 0x8cabdca1 && size >= 104 && dword(at + 92) === dword(at + 96))
        {
            packet = dword(at + 92);
        }
        if (dword(at) === 0xb7dc0791 && size >= 78 && dword(at + 24) === 0xbc19efc0)
        {
            video = data[at + 72] & 127;
        }
        at += size;
    }
    if (packet < 32 || !video)
    {
        return 0;
    }
    const steps = [];
    let last = -1;
    for (let at = end + 50; at + packet <= limit && steps.length < 48; at += packet)
    {
        const flags = data[at + 3];
        if (data[at] !== 0x82 || (flags & ~0x19) || data[at + 4] !== 0x5d)
        {
            continue;
        }
        const pad = (flags >>> 3) & 3;
        let pos = at + 11 + (pad === 3 ? 4 : pad);
        const parts = flags & 1 ? data[pos++] : 1;
        if ((flags & 1) && (parts >>> 6) !== 2)
        {
            continue;
        }
        for (let i = 0; i < (parts & 63) && pos + 15 <= at + packet; i++)
        {
            const extra = data[pos + 6];
            if (extra >= 8 && pos + 7 + extra <= at + packet
                && (data[pos] & 127) === video && dword(pos + 2) === 0)
            {
                const ms = dword(pos + 11);
                if (last >= 0 && ms - last >= 4 && ms - last <= 200)
                {
                    steps.push(ms - last);
                }
                last = ms;
            }
            pos += 7 + extra;
            if (!(flags & 1) || pos + 2 > at + packet)
            {
                break;
            }
            pos += 2 + view.getUint16(pos, true);
        }
    }
    steps.sort((a, b)=>a - b);
    const base = steps[steps.length >> 1];
    const close = steps.filter(n=>Math.abs(n - base) <= 1);
    return close.length >= 4 && close.length * 2 >= steps.length
        ? 1000 * close.length / close.reduce((sum, n)=>sum + n, 0) : 0;
}
