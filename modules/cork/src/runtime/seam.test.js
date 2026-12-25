/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formRegion } from '../region.js';
import { placeTestWorkspace } from '../testing/workspace.fixture.js';
import { seamStop } from './seam.js';

const EBX = 3, ESP = 4, ESI = 6;
/** Two loads off ebx and esi, then a store off each: mov eax, [ebx]; mov ecx, [esi];
 * mov [ebx + 8], eax; mov [esi + 16], ecx; hlt. */
const APART = [0x8b, 0x03, 0x8b, 0x0e, 0x89, 0x43, 0x08, 0x89, 0x4e, 0x10, 0xf4];

test('a region stops at the first access past a seam from an earlier one by the same registers',
    async()=>{
        await placeTestWorkspace();
        /** @param {number[]} code @param {Record<number, number>} registers
         * @param {(frame: number) => boolean} [seam] */
        const stop = (code, registers, seam = ()=>true)=>{
            const { blocks: [block] } = formRegion(at=>code[at - 0x1000] ?? 0xf4, 0x1000);
            const at = seamStop(block, { word: 4, reg: r=>registers[r] ?? 0, seam });
            return at < 0 ? at : at - 0x1000;
        };
        assert.equal(stop(APART, { [EBX]: 0x2fff8, [ESI]: 0x51000 }), 4, 'the store off ebx');
        assert.equal(stop(APART, { [EBX]: 0x51000, [ESI]: 0x2fff0 }), -1,
            'by esi the first instruction does not go: it is not what held the region');
        assert.equal(stop(APART, { [EBX]: 0x2fff8, [ESI]: 0x51000 }, frame=>frame !== 2), -1,
            'two frames side by side in the memory are no seam');
        assert.equal(stop(APART, { [EBX]: 0x2fff6, [ESI]: 0x51000 }), -1,
            'the store itself straddles the seam');
        assert.equal(stop(APART, { [EBX]: 0x51000, [ESI]: 0x61000 }), -1, 'none passes one');
        // add ebx, 8 between, and a push below a frame's start after a read above it.
        assert.equal(stop([0x8b, 0x03, 0x83, 0xc3, 0x08, 0x8b, 0x0b, 0xf4], { [EBX]: 0x2fff8 }), 5,
            'a register moved by a constant');
        assert.equal(stop([0x8b, 0x03, 0x8b, 0x19, 0x8b, 0x43, 0x08, 0xf4], { [EBX]: 0x2fff8 }), -1,
            'a register loaded since holds what is not known');
        assert.equal(stop([0x8b, 0x04, 0x24, 0x50, 0xf4], { [ESP]: 0x30000 }), 3, 'a push');
    });
