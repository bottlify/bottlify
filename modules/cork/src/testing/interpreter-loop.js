/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The shape of a program's bytecode interpreter: a loop too large for one region, a switch over
 * its operations at the head, each operation with branches and a call out. */

/** @param {number} value */
const le32 = value=>[0, 8, 16, 24].map(shift=>value >>> shift & 0xff);

/**
 * @param {number} cases  its operations, met in turn
 * @returns {{ start: number, pieces: [number, number[]][] }}  where it begins, ending at a hlt,
 *     and what lies at each address
 */
export function interpreterLoop(cases){
    const [CODE, OPS, TABLE, OUT, LENGTH] = [0x10000, 0x40000, 0x48000, 0x50000, cases * 3];
    /** @type {number[]} */
    const code = [];
    const at = ()=>CODE + code.length;
    /** @param {number} size @param {number} flag */
    const branches = (size, flag)=>{
        for (let k = 0; k < size; k++)
        {
            // add ebx, eax; test bl, flag; jz over: add edx, k; xor edx, ebx
            code.push(0x01, 0xc3, 0xf6, 0xc3, flag << k & 0xff, 0x74, 0x03, 0x83, 0xc2, k,
                0x31, 0xda);
        }
    };
    // mov esi, OPS; mov ecx, LENGTH; HEAD: movzx eax, word [esi]; add esi, 2;
    // cmp eax, cases - 1; ja (never); jmp [TABLE + eax*4]
    code.push(0xbe, ...le32(OPS), 0xb9, ...le32(LENGTH));
    const head = at();
    code.push(0x0f, 0xb7, 0x06, 0x83, 0xc6, 0x02, 0x3d, ...le32(cases - 1), 0x0f, 0x87,
        ...le32(0), 0xff, 0x24, 0x85, ...le32(TABLE));
    const starts = Array.from({ length: cases }, (_, one)=>{
        const start = at();
        branches(4, 1);
        code.push(0xe8, ...le32(OUT + one % 8 * 0x100 - (at() + 5)));
        branches(3, 4);
        // dec ecx; jz the hlt after; jmp HEAD; hlt
        code.push(0x49, 0x74, 0x05, 0xe9, ...le32(head - (at() + 8)), 0xf4);
        return start;
    });
    // add eax, one; twenty times: test al, k; jz over: xor eax, edx; ret
    const callees = Array.from({ length: 8 }, (_, one)=>/** @type {[number, number[]]} */ (
        [OUT + one * 0x100, [0x83, 0xc0, one, ...Array.from({ length: 20 }, (__, k)=>
            [0xa8, 1 << k % 8, 0x74, 0x02, 0x31, 0xd0]).flat(), 0xc3]]));
    return { start: CODE, pieces: [[CODE, code], [TABLE, starts.flatMap(le32)], [OPS,
        Array.from({ length: LENGTH }, (_, i)=>le32(i * 7 % cases).slice(0, 2)).flat()],
    ...callees] };
}
