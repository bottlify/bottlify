/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that loads as a game does, a megabyte a step, and ends: half of each megabyte read
 * by 64 KB and half by 4 KB, a megabyte of a second file looked at through a view, what was
 * read unpacked by a loop of the program's into another buffer and handed to OpenGL as a
 * texture, sixty-four routines that never ran before each run hot, and a frame shown.
 * What it costs is a load's: nothing in it settles. `tools/run/load-garbage.mjs` reads it.
 */

import { buildExe } from './make-pe.mjs';
import { call, importsWith, setupCode, setupData, storeEax, u32 } from './gl-program.mjs';

export const MB = 1 << 20;
/** Where what is read lies, and what it is unpacked into: free at the start of a 32-bit run. */
const [RAW, OUT] = [0x20000000, 0x20200000];
/** Routines a step meets, the bytes each takes, and the turns of its loop. */
export const ROUTINES = 64;
const ROUTINE = 32;
const TURNS = 4000;
const [GENERIC_READ, OPEN_EXISTING] = [0x80000000, 3];

/** The files it reads, as its bundle has them. */
export const FILES = { level: 'level.bin', textures: 'textures.bin' };

/**
 * @param {{ megabytes: number, stays?: boolean }} shape  `stays`: having loaded it does not end,
 *     but calls every routine again and sleeps 1 ms, for ever
 * @returns {Uint8Array}
 */
export function loadProgram({ megabytes, stays = false }){
    const path = (/** @type {string} */ name)=>[...Buffer.from(`C:\\${name}`), 0];
    return buildExe({
        imports: importsWith({
            'KERNEL32.dll': ['CreateFileA', 'ReadFile', 'CreateFileMappingA', 'MapViewOfFile',
                'UnmapViewOfFile', 'VirtualAlloc', ...stays ? ['Sleep'] : []],
            'OPENGL32.dll': ['glBindTexture', 'glTexImage2D', 'glClear'],
        }),
        codeSize: 0x4000 + megabytes * ROUTINES * ROUTINE,
        data: { ...setupData(), level: path(FILES.level), textures: path(FILES.textures),
            file: u32(0), section: u32(0), view: u32(0), moved: u32(0), step: u32(0) },
        code: ({ iat, at, code })=>{
            const push = (/** @type {string} */ name)=>[0xff, 0x35, ...u32(at(name))];
            const invoke = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
            const pushed = (/** @type {number} */ value)=>[0x68, ...u32(value)];
            const open = (/** @type {string} */ name)=>call(iat, 'CreateFileA',
                [at(name), GENERIC_READ, 1, 0, OPEN_EXISTING, 0, 0]);
            const read = (/** @type {number} */ to, /** @type {number} */ size)=>[
                ...pushed(0), ...pushed(at('moved')), ...pushed(size), ...pushed(to),
                ...push('file'), ...invoke('ReadFile')];
            const pieces = [
                ...Array.from({ length: 8 }, (_, k)=>read(RAW + k * 0x10000, 0x10000)),
                ...Array.from({ length: 128 }, (_, k)=>read(RAW + MB / 2 + k * 0x1000, 0x1000)),
            ].flat();
            const setup = [...setupCode(iat, at),
                ...[RAW, OUT].flatMap(place=>call(iat, 'VirtualAlloc', [place, MB, 0x3000, 4])),
                ...open('level'), ...storeEax(at('file')),
                ...open('textures'),
                // CreateFileMappingA(eax, 0, PAGE_READONLY, 0, 0, 0)
                ...pushed(0), ...pushed(0), ...pushed(0), ...pushed(2), ...pushed(0), 0x50,
                ...invoke('CreateFileMappingA'), ...storeEax(at('section'))];
            const routines = code(0x4000);
            const step = [...pieces,
                // MapViewOfFile(section, FILE_MAP_READ, 0, step * MB, MB), a word of each page
                ...pushed(MB), 0xa1, ...u32(at('step')), 0xc1, 0xe0, 20, 0x50, ...pushed(0),
                ...pushed(4), ...push('section'), ...invoke('MapViewOfFile'),
                ...storeEax(at('view')), 0x89, 0xc6, 0xb9, ...u32(MB / 0x1000),
                0x03, 0x16, 0x81, 0xc6, ...u32(0x1000), 0x49, 0x75, 0xf5,
                ...push('view'), ...invoke('UnmapViewOfFile'),
                // lodsd; rol eax, 7; xor eax, imm32; stosd; dec ecx; jnz
                0xbe, ...u32(RAW), 0xbf, ...u32(OUT), 0xb9, ...u32(MB / 4),
                0xad, 0xc1, 0xc0, 7, 0x35, ...u32(0x5bd1e995), 0xab, 0x49, 0x75, 0xf3,
                // ebx = routines + step * (ROUTINES * ROUTINE); each called
                0xa1, ...u32(at('step')), 0x69, 0xd8, ...u32(ROUTINES * ROUTINE), 0x81, 0xc3,
                ...u32(routines), 0xbe, ...u32(ROUTINES),
                0xff, 0xd3, 0x81, 0xc3, ...u32(ROUTINE), 0x4e, 0x75, 0xf5,
                // glBindTexture(GL_TEXTURE_2D, step + 1)
                0xa1, ...u32(at('step')), 0x40, 0x50, ...pushed(0x0de1),
                ...invoke('glBindTexture'),
                ...call(iat, 'glTexImage2D', [0x0de1, 0, 0x8058, 512, 512, 0, 0x1908, 0x1401, OUT]),
                ...call(iat, 'glClear', [0x4000]), ...push('hdc'), ...invoke('SwapBuffers'),
                0xff, 0x05, ...u32(at('step')), 0x81, 0x3d, ...u32(at('step')),
                ...u32(megabytes)];
            const main = [...setup, ...step];
            // jb to the first piece
            main.push(0x0f, 0x82, ...u32(setup.length - (main.length + 6)));
            if (stays)
            {
                const again = [0xbb, ...u32(routines), 0xbe, ...u32(megabytes * ROUTINES),
                    0xff, 0xd3, 0x81, 0xc3, ...u32(ROUTINE), 0x4e, 0x75, 0xf5,
                    ...call(iat, 'Sleep', [1])];
                main.push(...again, 0xe9, ...u32(-(again.length + 5)));
            }
            main.push(...call(iat, 'ExitProcess', [0]));
            if (main.length > 0x4000)
            {
                throw new Error(`load-program: ${main.length} bytes of main`);
            }
            while (main.length < 0x4000)
            {
                main.push(0xcc);
            }
            for (let n = 0; n < megabytes * ROUTINES; n++)
            {
                // mov ecx, TURNS; add eax, n'; rol eax, k; xor eax, n''; dec ecx; jnz; ret
                const body = [0xb9, ...u32(TURNS), 0x05, ...u32(n * 2654435761),
                    0xc1, 0xc0, 1 + n % 31, 0x35, ...u32(n * 0x9e3779b1 ^ 0x55), 0x49, 0x75, 0xf0,
                    0xc3];
                for (let k = 0; k < ROUTINE; k++)
                {
                    main.push(body[k] ?? 0xcc);
                }
            }
            return main;
        },
    });
}
