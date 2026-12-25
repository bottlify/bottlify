/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A game that loads: round and round it opens a file two folders down by a name with slashes,
 * reads 4 KB, closes it, asks for a file that is not there, as one does of each place a file may
 * come from, and takes a block of its heap and gives it back. Dev tooling, never imported by a
 * package.
 */

import { at, held, widthProgram } from './width-program.mjs';

const PIECE = 0x1000;
/** Host calls of a round. */
export const LOAD_CALLS = 6;

const [READ, WRITE, CREATE_ALWAYS, OPEN_EXISTING] = [0x80000000, 0x40000000, 2, 3];

/** @param {32 | 64} [bits] */
export function loadRoundsProgram(bits = 32){
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateDirectoryA', 'CreateFileA', 'ReadFile', 'WriteFile',
            'CloseHandle', 'GetProcessHeap', 'HeapAlloc', 'HeapFree', 'ExitProcess'] },
        data: { file: 8, heap: 8, buffer: 8, block: 8, moved: 8 },
        text: { base: 'C:\\base', maps: 'C:\\base\\maps', level: 'C:\\base/maps/level_one.map',
            absent: 'C:\\base/maps/level_one.override.map' },
    }, w=>{
        w.call('CreateDirectoryA', [at('base'), 0]);
        w.call('CreateDirectoryA', [at('maps'), 0]);
        w.call('GetProcessHeap');
        w.keep('heap');
        w.call('HeapAlloc', [held('heap'), 0, PIECE]);
        w.keep('buffer');
        w.call('CreateFileA', [at('level'), WRITE, 0, 0, CREATE_ALWAYS, 0, 0]);
        w.keep('file');
        w.call('WriteFile', [held('file'), held('buffer'), PIECE, at('moved'), 0]);
        w.call('CloseHandle', [held('file')]);
        w.label('again');
        w.call('CreateFileA', [at('level'), READ, 1, 0, OPEN_EXISTING, 0, 0]);
        w.keep('file');
        w.call('ReadFile', [held('file'), held('buffer'), PIECE, at('moved'), 0]);
        w.call('CloseHandle', [held('file')]);
        w.call('CreateFileA', [at('absent'), READ, 1, 0, OPEN_EXISTING, 0, 0]);
        w.call('HeapAlloc', [held('heap'), 0, 0x2a00]);
        w.keep('block');
        w.call('HeapFree', [held('heap'), 0, held('block')]);
        w.jump('jmp', 'again');
    });
}
