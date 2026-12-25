/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * conio.h: a key and a character of the console, narrow and wide. What is written goes where the
 * process's output does, the descriptor stdout starts on, as it is. No key ever comes: there is
 * no console to press one at, so a read answers the end of the input, but for a key the program
 * itself put back, and `_kbhit` says so beforehand.
 */

import { encodeAnsi } from '../kernel32/locale.js';
import { cdecl } from './cdecl.js';
import { EINVAL } from './globals.js';
import { wholeAddress } from '../common/pointers.js';

const EOF = -1;
const WEOF = 0xffff;

/**
 * @param {{ guest: import('../common/guest.js').Guest, errno: (code: number) => void,
 *     put: (bytes: Uint8Array) => void }} host  `put`: bytes to the console
 * @returns {Record<string, any>}
 */
export function createConsoleFunctions({ guest, errno, put }){
    /**
     * @param {{ letter: '' | 'w', unit: 1 | 2, key: string, type: string, end: number }} width
     *     `letter` in the names, `key` the type of a key, `end` the answer that is none
     */
    const functionsOf = ({ letter, unit, key, type, end })=>{
        const mask = unit === 1 ? 0xff : 0xffff;
        /** The one key put back; `end` for none. */
        let kept = end;
        /** @param {number} character */
        const write = character=>{
            put(encodeAnsi(String.fromCharCode(character & mask)));
            return character & mask;
        };
        const read = ()=>{
            const pressed = kept;
            kept = end;
            return pressed;
        };
        const [get, getEchoed, putOne, unget, gets, puts] = ['get@ch', 'get@che', 'put@ch',
            'unget@ch', letter === '' ? 'cgets' : 'cgetws', letter === '' ? 'cputs' : 'cputws']
            .map(name=>`_${name.replace('@', letter)}`);
        return {
            [get]: cdecl(`${key} ${get}(void)`, read, end),
            [getEchoed]: cdecl(`${key} ${getEchoed}(void)`, ()=>{
                const pressed = read();
                return pressed === end ? end : write(pressed);
            }, end),
            [putOne]: cdecl(`${key} ${putOne}(${unit === 1 ? 'int' : 'wchar_t'} c)`,
                ([character])=>write(character), end),
            /** One key is kept, and no second over it. */
            [unget]: cdecl(`${key} ${unget}(${key} c)`, ([character])=>{
                if (kept !== end || (character | 0) === EOF || (character & mask) === end)
                {
                    return end;
                }
                kept = character & mask;
                return kept;
            }, end),
            /** Its buffer's first character is the room, the second the length read. */
            [gets]: cdecl(`${type} *${gets}(${type} *buffer)`, ([buffer])=>{
                const at = wholeAddress(buffer);
                if (at === 0)
                {
                    errno(EINVAL);
                    return 0;
                }
                guest.fill(at + unit, 0, 2 * unit);
                return 0;
            }),
            [`${gets}_s`]: cdecl(`errno_t ${gets}_s(${type} *buffer, size_t numberOfElements, `
                + 'size_t *pSizeRead)', ([buffer, size, length])=>{
                if (wholeAddress(buffer) === 0 || wholeAddress(size) === 0
                    || wholeAddress(length) === 0)
                {
                    errno(EINVAL);
                    return EINVAL;
                }
                guest.fill(wholeAddress(buffer), 0, unit);
                guest.setPtr(wholeAddress(length), 0);
                return 0;
            }),
            /** 0, or -1 with EINVAL for no text. */
            [puts]: cdecl(`int ${puts}(const ${type} *text)`, ([text])=>{
                const at = wholeAddress(text);
                if (at === 0)
                {
                    errno(EINVAL);
                    return EOF;
                }
                put(encodeAnsi(unit === 1 ? guest.cstr(at, MAX_TEXT) : guest.wstr(at, MAX_TEXT)));
                return 0;
            }, EOF),
            ...unit === 1 ? { _kbhit: cdecl('int _kbhit(void)', ()=>(kept === end ? 0 : 1), 0) }
                : {},
        };
    };
    return { ...functionsOf({ letter: '', unit: 1, key: 'int', type: 'char', end: EOF }),
        ...functionsOf({ letter: 'w', unit: 2, key: 'wint_t', type: 'wchar_t', end: WEOF }) };
}

const MAX_TEXT = 1 << 20;
