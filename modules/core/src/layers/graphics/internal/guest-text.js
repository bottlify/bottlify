/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { streamDecoder, utf8, windows1252 } from '../../../system/text.js';
import { SCAN_WINDOW } from '../../win32/common/scan-windows.js';

/**
 * A counted shader or label carries one code unit per byte, including NUL
 * and C1 control codes. Keep each argument list inside the engine's limit.
 *
 * @param {string} text @param {number} offset @param {Uint8Array} part
 */
function appendLatin1(text, offset, part){
    for (let at = 0; at < part.length; at += 0x2000)
    {
        text += String.fromCharCode(...part.subarray(at, at + 0x2000));
    }
    return text;
}

/** @param {import('../../../system/port.js').Port} guest @param {number} at @param {number} n */
export const latin1At = (guest, at, n)=>guest.foldBytes(at, n, appendLatin1, '');

/**
 * @typedef {{ text: string, done: boolean, encoding: 'latin1' | 'utf-8' | 'windows-1252',
 *     decoder?: ReturnType<typeof streamDecoder> }} Label
 */

/** @param {Label} state @param {number} offset @param {Uint8Array} part */
function appendLabel(state, offset, part){
    if (state.done)
    {
        return state;
    }
    const zero = part.indexOf(0);
    state.done = zero >= 0;
    const bytes = state.done ? part.subarray(0, zero) : part;
    if (state.encoding === 'latin1')
    {
        state.text = appendLatin1(state.text, offset, bytes);
    }
    else if (state.encoding === 'windows-1252')
    {
        state.text += windows1252.decode(bytes);
    }
    else if (state.done && !state.decoder)
    {
        state.text = utf8.decode(bytes);
    }
    else
    {
        state.decoder ??= streamDecoder();
        state.text += state.decoder.decode(bytes);
    }
    return state;
}

/**
 * A bounded byte string. Stop at virtual window boundaries and carry at most
 * the unfinished UTF-8 character across physical runs. A BOM is special only
 * at the beginning of the string.
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 * @param {number} limit @param {Label['encoding']} [encoding]
 */
export function labelAt(guest, at, limit, encoding = 'utf-8'){
    /** @type {Label} */
    const state = { text: '', encoding, done: false };
    for (let done = 0; done < limit && !state.done;)
    {
        const address = at + done;
        const length = Math.min(limit - done, SCAN_WINDOW - address % SCAN_WINDOW);
        guest.foldBytes(address, length, appendLabel, state);
        done += length;
    }
    return state.decoder ? state.text + state.decoder.end() : state.text;
}
