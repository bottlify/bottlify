/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that reads a file for ever in pieces of 4 KB into a buffer of its heap, from the
 * start again at its end, and writes each piece to a second file: a game loading its levels,
 * without the game. Dev tooling, never imported by a package.
 */

import { at, held, widthProgram } from './width-program.mjs';

const PIECE = 0x1000;
/** The pieces of each file. */
const PIECES = 16;
/** Host calls a round: a read, a write, and both files' pointers put back once a file. */
export const FILE_CALLS = 2 + 2 / PIECES;

const [READ_WRITE, CREATE_ALWAYS] = [0xc0000000, 2];

/** @param {32 | 64} [bits] */
export function fileRoundsProgram(bits = 32){
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateFileA', 'ReadFile', 'WriteFile', 'SetFilePointer',
            'GetProcessHeap', 'HeapAlloc', 'ExitProcess'] },
        data: { from: 8, to: 8, heap: 8, buffer: 8, moved: 8, left: 8 },
        text: { level: 'C:\\level.bin', copy: 'C:\\copy.bin' },
    }, w=>{
        for (const [name, file] of [['level', 'from'], ['copy', 'to']])
        {
            w.call('CreateFileA', [at(name), READ_WRITE, 0, 0, CREATE_ALWAYS, 0, 0]);
            w.keep(file);
        }
        w.call('GetProcessHeap');
        w.keep('heap');
        w.call('HeapAlloc', [held('heap'), 0, PIECE]);
        w.keep('buffer');
        /** Every piece of a file, by `piece`. @param {string} label @param {() => void} piece */
        const each = (label, piece)=>{
            w.store('left', 0, PIECES);
            w.label(label);
            piece();
            w.add('left', -1);
            w.jump('jnz', label);
        };
        each('fill', ()=>{
            w.call('WriteFile', [held('from'), held('buffer'), PIECE, at('moved'), 0]);
        });
        w.label('again');
        w.call('SetFilePointer', [held('from'), 0, 0, 0]);
        w.call('SetFilePointer', [held('to'), 0, 0, 0]);
        each('piece', ()=>{
            w.call('ReadFile', [held('from'), held('buffer'), PIECE, at('moved'), 0]);
            w.call('WriteFile', [held('to'), held('buffer'), PIECE, at('moved'), 0]);
        });
        w.jump('jmp', 'again');
    });
}
