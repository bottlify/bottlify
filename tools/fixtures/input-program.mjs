/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that reads its input as a DirectInput game does each frame, without a frame:
 * a buffered keyboard and mouse made and acquired once, then for ever GetDeviceState and
 * GetDeviceData of each, PeekMessage on a posted message, a few keys by GetKeyState and both
 * clocks. Its thread takes no input message, so its keys are the keyboard's as it is now.
 * Each round reads the same message without removing it. Dev tooling,
 * like `make-pe.mjs`, never imported by a package.
 */

import { buildExe } from './make-pe.mjs';
import { call, push, pushArgs, u32 } from './gl-program.mjs';
import { guid } from './tone-program.mjs';

/** The keys asked for by name each round: the arrows, Shift, Control and the left button. */
const KEYS = [0x25, 0x26, 0x27, 0x28, 0x10, 0x11, 0x01];
/** Four device calls, a message, the keys and two clocks. */
export const INPUT_CALLS = 7 + KEYS.length;

const WM_USER = 0x0400;

/** DIDFT_BUTTON and DIDFT_AXIS of any instance. */
const ANY_BUTTON = 0x00ffff0c;
const ANY_AXIS = 0x00ffff03;
/** DIDFT_OPTIONAL */
const OPTIONAL = 0x80000000;

/** Vtable slots, IUnknown's three first. */
const CREATE_DEVICE = 3;
const [SET_PROPERTY, ACQUIRE, GET_STATE, GET_DATA, SET_FORMAT] = [6, 7, 9, 10, 11];
const DIPROP_BUFFERSIZE = 1;

/** A DIOBJECTDATAFORMAT. @param {number} guidAt @param {number} offset @param {number} type */
const object = (guidAt, offset, type)=>[...u32(guidAt), ...u32(offset), ...u32(type), ...u32(0)];

/**
 * @param {{ reserve?: number, rounds?: number }} [shape]  `reserve`: `buildExe`'s. `rounds`: ends
 *     with 0 after so many, its counts of events on its thread's stack, as a game has them
 * @returns {Uint8Array}
 */
export function inputProgram({ reserve = 0, rounds = 0 } = {}){
    return buildExe({
        reserve,
        imports: {
            'DINPUT8.dll': ['DirectInput8Create'],
            'USER32.dll': ['PostMessageA', 'PeekMessageA', 'GetKeyState'],
            'KERNEL32.dll': ['ExitProcess', 'QueryPerformanceCounter', 'GetTickCount'],
        },
        codeSize: 0x600,
        data: {
            interface: guid('{BF798030-483A-4DA2-AA99-5D64ED369700}'),
            keyboardGuid: guid('{6F1D2B61-D5A0-11CF-BFC7-444553540000}'),
            mouseGuid: guid('{6F1D2B60-D5A0-11CF-BFC7-444553540000}'),
            input: u32(0), keyboard: u32(0), mouse: u32(0),
            // Every key a byte at its own scan code; no GUID is any object of the type.
            keys: Array.from({ length: 256 }, (_, key)=>
                object(0, key, (OPTIONAL | key << 8 | 0x0c) >>> 0)).flat(),
            axes: [0, 4, 8].flatMap(offset=>object(0, offset, (OPTIONAL | ANY_AXIS) >>> 0))
                .concat([12, 13, 14, 15].flatMap(offset=>
                    object(0, offset, (OPTIONAL | ANY_BUTTON) >>> 0))),
            // DIDATAFORMAT: its size, an object's, absolute or relative, the data's, the count.
            keyboardFormat: [24, 16, 2, 256, 256, 0].flatMap(u32),
            mouseFormat: [24, 16, 2, 16, 7, 0].flatMap(u32),
            // DIPROPDWORD: 32 events of the whole device.
            buffered: [20, 16, 0, 0, 32].flatMap(u32),
            message: new Array(28).fill(0),
            count: u32(0), countAt: u32(0), left: u32(rounds), counter: [...u32(0), ...u32(0)],
            state: new Array(256).fill(0), events: new Array(32 * 20).fill(0),
        },
        code: ({ iat, at })=>{
            /** @type {number[]} */
            const bytes = [];
            let step = 0;
            /** An HRESULT that failed ends the program with the step's number. */
            const check = ()=>{
                step++;
                bytes.push(0x85, 0xc0, 0x79, 11, ...push(step), 0xff, 0x15,
                    ...u32(iat('ExitProcess')));
            };
            /** @param {string} name @param {number} slot @param {number[]} args */
            const com = (name, slot, args)=>{
                bytes.push(...pushArgs(args), 0xa1, ...u32(at(name)), 0x50, 0x8b, 0x08,
                    0xff, 0x91, ...u32(slot * 4));
                check();
            };
            for (const [format, objects] of [['keyboardFormat', 'keys'], ['mouseFormat', 'axes']])
            {
                bytes.push(0xc7, 0x05, ...u32(at(format) + 20), ...u32(at(objects)));
            }
            bytes.push(...call(iat, 'DirectInput8Create',
                [0x400000, 0x800, at('interface'), at('input'), 0]));
            check();
            for (const name of ['keyboard', 'mouse'])
            {
                com('input', CREATE_DEVICE, [at(`${name}Guid`), at(name), 0]);
                com(name, SET_FORMAT, [at(`${name}Format`)]);
                com(name, SET_PROPERTY, [DIPROP_BUFFERSIZE, at('buffered')]);
                com(name, ACQUIRE, []);
                // One high pointer must not turn later argument lists into
                // doubles. A count of zero asks for no bytes at that address.
                com(name, GET_DATA, [20, 0xffff0000, at('count'), 0]);
            }
            bytes.push(...call(iat, 'PostMessageA', [0, WM_USER, 7, 8]));
            // push 0; mov [countAt], esp
            bytes.push(0x6a, 0, 0x89, 0x25, ...u32(at('countAt')));
            const round = bytes.length;
            // PM_NOREMOVE. A missing message would measure an empty queue.
            bytes.push(...call(iat, 'PeekMessageA', [at('message'), 0, WM_USER, WM_USER, 0]),
                0x85, 0xc0, 0x75, 11, ...call(iat, 'ExitProcess', [++step]));
            for (const [name, size] of /** @type {const} */ ([['keyboard', 256], ['mouse', 16]]))
            {
                com(name, GET_STATE, [size, at('state')]);
                if (rounds === 0)
                {
                    bytes.push(0xc7, 0x05, ...u32(at('count')), ...u32(32));
                    com(name, GET_DATA, [20, at('events'), at('count'), 0]);
                    continue;
                }
                // mov eax, [countAt]; mov dword [eax], 32; push 0; push eax
                bytes.push(0xa1, ...u32(at('countAt')), 0xc7, 0x00, ...u32(32), 0x6a, 0, 0x50);
                com(name, GET_DATA, [20, at('events')]);
            }
            for (const key of KEYS)
            {
                bytes.push(...call(iat, 'GetKeyState', [key]));
            }
            bytes.push(...call(iat, 'QueryPerformanceCounter', [at('counter')]),
                ...call(iat, 'GetTickCount'));
            if (rounds > 0)
            {
                // dec dword [left]; jnz past the exit
                bytes.push(0xff, 0x0d, ...u32(at('left')), 0x75, 11,
                    ...call(iat, 'ExitProcess', [0]));
            }
            bytes.push(0xe9);
            bytes.push(...u32(round - (bytes.length + 4)));
            return bytes;
        },
    });
}
