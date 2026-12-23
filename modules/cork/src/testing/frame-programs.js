/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded programs of memory accesses about the ends of 64 KiB frames, for the gates that run
 * one with its frames placed two ways and compare all it leaves: the translator's own
 * (`emit/frames.itest.js`) and a space's in one run against its frame table (core's
 * `flat-space.itest.js`).
 */

export const CODE = 0x401000;
export const STACK = 0xf00000;
/** Where the pointers start: about a frame end, so a turn window crosses it, and inside frames. */
export const AREAS = [0x2ffc0, 0x7ffe0, 0xa0010, 0x13ff00, 0x38000, 0x88040, 0xa7ff0, 0x148100];
export const SPAN = 0x200;
/** The thread's stack run each side of its start: past the short proof's slack both ways. */
export const STACK_RUN = 0x30000;
/** The functions the programs call: one its caller pops the argument of, one that pops it. */
const CDECL = CODE + 0x800;
const STDCALL = CODE + 0x810;
/** A stack a program sets up itself, ordinary memory at a frame's start. */
export const OTHER_STACK = 0x50002;
export const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
/** The pointers each turn loads (`pointers`): their values the planner cannot see into, so
 * the turn's accesses are groups checked each turn, not a stream hoisted out of the loop. */
export const POINTERS = 0x60000;

/** @param {number} value */
export const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

/** @param {number} seed */
export function random(seed){
    let state = seed >>> 0;
    return (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % n;
    };
}

/**
 * A program of `turns` turns, each a few accesses off esi and edi - in half of
 * the programs the two loaded each turn from a table (`POINTERS`), else moved
 * by a stride - and the table.
 *
 * @param {number} seed
 */
export function generate(seed){
    const pick = random(seed);
    const from = AREAS[pick(AREAS.length)];
    const to = AREAS[pick(AREAS.length)] + 0x40;
    const turns = 150 + pick(250);
    const loaded = seed % 2 === 0;
    const table = Array.from({ length: turns + 1 }, ()=>[
        AREAS[pick(AREAS.length)] + pick(0xc0) - 0x60,
        AREAS[pick(AREAS.length)] + pick(0xc0) - 0x60]);
    const stride = [4, -4, 8, 2][pick(4)] & 0xff;
    /** @param {number} rm 6 esi, 7 edi @param {number} reg */
    const at = (rm, reg)=>[0x80 | reg << 3 | rm, ...le((pick(0x80) - 0x40) | 0)];
    const forms = [
        ()=>[0x8b, ...at(6, 0)], // mov eax, [esi + d]
        ()=>[0x89, ...at(6, 3)], // mov [esi + d], ebx
        ()=>[0x01, ...at(7, 0)], // add [edi + d], eax
        ()=>[0x33, ...at(6, 3)], // xor ebx, [esi + d]
        ()=>[0x0f, 0xb7, ...at(7, 0)], // movzx eax, word [edi + d]
        ()=>[0x88, ...at(7, 0)], // mov [edi + d], al
        ()=>[0x66, 0x89, ...at(6, 3)], // mov [esi + d], bx
        ()=>[0xff, ...at(6, 6), 0x8f, ...at(7, 0)], // push dword [esi + d]; pop dword [edi + d]
        ()=>[0x01, 0xd8], // add eax, ebx
        ()=>[0xc1, 0xc3, 0x05], // rol ebx, 5
        // push ebp; mov ebp, esp; push eax; mov eax, [ebp - 4]; mov esp, ebp; pop ebp
        ()=>[0x55, 0x89, 0xe5, 0x50, 0x8b, 0x45, 0xfc, 0x89, 0xec, 0x5d],
        // mov ecx, esp; mov esp, OTHER: a stack of its own, as a fiber's, outside the
        // stack's run, across a frame's end; push ebx; mov esp, ecx; and what the push
        // wrote read back by its address: mov eax, [OTHER - 4]
        ()=>[0x89, 0xe1, 0xbc, ...le(OTHER_STACK), 0x53, 0x89, 0xcc, 0xa1,
            ...le(OTHER_STACK - 4)],
        // test bl, 1; jz past; push ebx; call CDECL; add esp, 4; past: mov eax, [esp]:
        // a join of a way through a call and one past it, each its own proof of esp
        (/** @type {number} */ place)=>[0xf6, 0xc3, 0x01, 0x74, 0x09, 0x53, 0xe8,
            ...le(CDECL - (CODE + place + 11)), 0x83, 0xc4, 0x04, 0x8b, 0x04, 0x24],
        // push ebx; call STDCALL, which pops it; mov eax, [esp]
        (/** @type {number} */ place)=>[0x53, 0xe8, ...le(STDCALL - (CODE + place + 6)),
            0x8b, 0x04, 0x24],
    ];
    // mov esi, from; mov edi, to; mov edx, turns; mov eax, ..; mov ebx, ..
    const code = [0xbe, ...le(from), 0xbf, ...le(to), 0xba, ...le(turns),
        0xb8, ...le(0x12345678), 0xbb, ...le(0x9abcdef0)];
    const loop = code.length;
    if (loaded)
    {
        // mov esi, [edx * 8 + POINTERS]; mov edi, [edx * 8 + POINTERS + 4]
        code.push(0x8b, 0x34, 0xd5, ...le(POINTERS), 0x8b, 0x3c, 0xd5, ...le(POINTERS + 4));
    }
    for (let k = 2 + pick(8); k > 0; k--)
    {
        // Keep the original seed range reproducible, extend it with the two calls.
        code.push(...forms[pick(seed <= 200 ? forms.length - 2 : forms.length)](code.length));
    }
    if (pick(3) === 0)
    {
        // push esi; push edi; mov ecx, n; cld; rep movsd; pop edi; pop esi
        code.push(0x56, 0x57, 0xb9, ...le(1 + pick(12)), 0xfc, 0xf3, 0xa5, 0x5f, 0x5e);
    }
    // add esi, stride; add edi, stride; dec edx; jnz loop; hlt
    code.push(0x83, 0xc6, stride, 0x83, 0xc7, stride, 0x4a);
    code.push(0x0f, 0x85, ...le(loop - (code.length + 6)), 0xf4);
    // CDECL: mov eax, [esp+4]; xor eax, 0x55; ret. STDCALL: add eax, [esp+4]; ret 4.
    code.push(...new Array(CDECL - CODE - code.length).fill(0xf4),
        0x8b, 0x44, 0x24, 0x04, 0x35, 0x55, 0, 0, 0, 0xc3,
        ...new Array(STDCALL - CDECL - 10).fill(0xf4), 0x03, 0x44, 0x24, 0x04, 0xc2, 0x04, 0);
    return { code, table: table.flatMap(([a, b])=>[...le(a), ...le(b)]) };
}
