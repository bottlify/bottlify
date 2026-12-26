/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many instructions OpenGL's busiest routines run a call, once the call has been made before.
 * Doom 3 makes some twenty thousand of these calls a frame, and every tenth instruction of its
 * thread was one of theirs: a check put into the road all of them take is a cost to be seen here.
 * And that the short road and the long one leave the same record.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from '../../opengl/constants.js';
import { GL_COMMANDS } from '../../opengl/commands.js';
import { GL_BLOCK, GL_DOUBT, GL_REPEATS, SHADOW } from '../block.js';
import { createTestMachine } from '../../../../../../cork/src/testing/machine.js';
import { TEB_GL_CONTEXT } from './assemble.js';
import { commandCode } from './command.js';

const ROUTINE = 0x180000;
const TRAP = 0x190000;
const RETURN = 0x190010;
const TEB = 0x1a0000;
const STACK = 0x3f0000;
const BLOCK = 0x200000;
const RING = 0x300000;
const DATA = 0x1c0000;

/** @param {{ code?: typeof commandCode }} [given] */
function glRoutines({ code = commandCode } = {}){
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

/** @param {number[]} values */
const floats = values=>Array.from(new Uint8Array(Float32Array.from(values).buffer));

/** By call: its arguments the k-th time, and the most instructions one takes.
 * @type {Record<string, [(k: number) => number[], number]>} */
const CALLS = {
    glProgramEnvParameter4fvARB: [()=>[GL.VERTEX_PROGRAM_ARB, 5, DATA], 49],
    glVertexAttribPointerARB: [k=>[8, 2, GL.FLOAT, 0, 60, 56 + k * 64], 55],
    glDrawElements: [k=>[GL.TRIANGLES, 300 + 3 * k, GL.UNSIGNED_SHORT, DATA], 113],
    glActiveTextureARB: [k=>[GL.TEXTURE0 + (k & 3)], 24],
    glBindTexture: [k=>[GL.TEXTURE_2D, 10 + (k & 7)], 42],
    glVertexPointer: [k=>[3, GL.FLOAT, 60, k * 64], 41],
    glColorPointer: [k=>[4, GL.UNSIGNED_BYTE, 60, 12 + k * 64], 41],
    glBindBufferARB: [k=>[GL.ARRAY_BUFFER, 1 + (k & 7)], 44],
    glDepthMask: [k=>[k & 1], 22],
};

for (const [name, [argsOf, most]] of Object.entries(CALLS))
{
    test(`${name} takes at most ${most} instructions a call made before`, ()=>{
        const { machine, call } = glRoutines();
        for (let k = 0; k < 24; k++)
        {
            machine.write(DATA, floats([k + 1, 2, 3, 4]));
            const { instructions, left, record } = call(name, ...argsOf(k));
            assert.equal(left, false, 'the routine takes it');
            assert.ok(record.length > 0, 'and makes a record');
            assert.ok(k < 16 || instructions <= most, `${instructions} instructions`);
        }
    });
}

test('a parameter written again as it was makes no record, and one that moved the record any'
    + ' first write makes', ()=>{
    for (const target of [GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB])
    {
        for (const [name, argsOf] of /** @type {[string, (v: number[]) => number[]][]} */ ([
            ['glProgramEnvParameter4fvARB', ()=>[target, 7, DATA]],
            ['glProgramLocalParameter4fvARB', ()=>[target, 7, DATA]],
            ['glProgramEnvParameter4fARB', words=>[target, 7, ...words]],
            ['glProgramLocalParameter4fARB', words=>[target, 7, ...words]],
        ]))
        {
            const { machine, call } = glRoutines();
            /** @param {number[]} values */
            const write = values=>{
                machine.write(DATA, floats(values));
                return call(name, ...argsOf([...new Uint32Array(
                    Float32Array.from(values).buffer)]));
            };
            /** A record without what places it: the address its pointer has been given. */
            const plain = (/** @type {number[]} */ record)=>[...record.slice(0, 16),
                ...record.slice(-16)];
            write([1, 2, 3, 4]);
            const again = write([1, 2, 3, 4]);
            assert.deepEqual(again.record, [], `${name}: as it was`);
            // Nine of ten are such in Doom 3; a fragment program's is found by one test more.
            assert.ok(again.instructions <= (/Env/.test(name) ? 33 : 45),
                `${name}: ${again.instructions} instructions`);
            for (const values of [[9, 2, 3, 4], [9, 2, 3, 5], [NaN, 2, 3, 5]])
            {
                const short = write(values);
                assert.ok(short.instructions < 80, `${name}: by the short road`);
                assert.deepEqual(write(values).record, [], `${name}: kept`);
                // Under another stamp nothing kept is known: the long road.
                machine.writeU32(BLOCK + GL_REPEATS.STAMP, 2);
                const long = write(values);
                assert.ok(long.instructions > 80, `${name}: by the long road`);
                assert.deepEqual(plain(short.record), plain(long.record), name);
                machine.writeU32(BLOCK + GL_REPEATS.STAMP, 3);
                write(values);
            }
        }
    }
});
