/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** OpenGL's command routines on cork's test machine, and how many instructions each call ran. */

import { createTestMachine } from '../../../../../../cork/src/testing/machine.js';
import { commandCode } from './command.js';
import { GL_COMMANDS } from '../../opengl/commands.js';
import { GL_BLOCK, GL_DOUBT, GL_REPEATS, SHADOW } from '../block.js';
import { TEB_GL_CONTEXT } from './assemble.js';

const ROUTINE = 0x180000;
const TRAP = 0x190000;
const RETURN = 0x190010;
const TEB = 0x1a0000;
const STACK = 0x3f0000;
export const BLOCK = 0x200000;
export const RING = 0x300000;
export const DATA = 0x1c0000;

/** @param {{ code?: typeof commandCode }} [given] */
export function glRoutines({ code = commandCode } = {}){
    const machine = createTestMachine({ ramSize: 1 << 22 });
    /** @param {number} at */
    const readU32 = at=>new DataView(Uint8Array.from(machine.read(at, 4)).buffer)
        .getUint32(0, true);
    machine.write(TRAP, [0xf4]);
    machine.write(RETURN, [0xf4]);
    machine.writeU32(TEB + TEB_GL_CONTEXT, BLOCK);
    machine.writeU32(BLOCK + SHADOW.COMMANDS, RING);
    machine.writeU32(BLOCK + SHADOW.COMMAND_BYTES, 0x10000);
    machine.writeU32(BLOCK + GL_DOUBT.EPOCH, 1);
    machine.writeU32(BLOCK + GL_REPEATS.STAMP, 1);
    machine.writeU32(BLOCK + GL_BLOCK.ARRAYS, 1);
    /** @type {Map<string, number>} */
    const placed = new Map();
    return {
        machine,
        /**
         * A call as a program makes it, by its export: the instructions from its first to its
         * return, whether the host was left to make it, and the bytes it put in the ring.
         *
         * @param {string} name @param {number[]} args
         */
        call(name, ...args){
            let at = placed.get(name);
            if (at === undefined)
            {
                at = ROUTINE + placed.size * 0x800;
                placed.set(name, at);
                machine.write(at, Array.from(code(at, TRAP, { ...GL_COMMANDS.COMMANDS[name],
                    slot: GL_COMMANDS.commandSlot(name), thread: true })));
            }
            const head = readU32(BLOCK + SHADOW.COMMAND_HEAD);
            machine.writeU32(STACK, RETURN);
            args.forEach((word, k)=>machine.writeU32(STACK + 4 + 4 * k, word >>> 0));
            machine.setReg('esp', STACK);
            machine.setFsBase(TEB);
            const { retired } = machine.runProgram(at);
            const left = machine.eip() !== RETURN + 1;
            const end = readU32(BLOCK + SHADOW.COMMAND_HEAD);
            const record = Array.from(machine.read(RING + head, end - head));
            // Less the `hlt` it came back to.
            return { instructions: retired - 1, left, record,
                kept: ['ebx', 'esi', 'edi', 'ebp'].map(reg=>machine.reg(reg)) };
        },
    };
}
