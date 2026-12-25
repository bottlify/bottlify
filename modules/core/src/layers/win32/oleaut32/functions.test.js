/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHive, HKEY_CLASSES_ROOT } from '../advapi32/registry.js';
import { buildImage, buildResources } from '../../loader/internal/resources.test.js';
import { createAutomationFunctions, OLEAUT32_ORDINALS } from './functions.js';
import { IID_ITYPELIB } from './objects.js';
import * as types from './vartypes.js';
import { readIntoBy } from '../kernel32/vfs.js';
import { guestOver } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

const S_OK = 0x00000000;
const E_INVALIDARG = 0x80070057;
const DISP_E_TYPEMISMATCH = 0x80020005;
const DISP_E_OVERFLOW = 0x8002000a;

const VT_EMPTY = 0;
const VT_I2 = 2;
const VT_I4 = 3;
const VT_R8 = 5;
const VT_BSTR = 8;
const VT_UNKNOWN = 13;
const VT_UI1 = 17;
const VT_BYREF = 0x4000;

const VARIANT_ALPHABOOL = 0x0002;
const VT_BOOL = 11;

/** Guest addresses the fixtures use; far enough apart that nothing overlaps. */
const TEXT = 0x1000;
const VARIANT_A = 0x2000;
const VARIANT_B = 0x2020;
const SLOT = 0x2100;

function fakeHost(){
    const bytes = new Uint8Array(0x10000);
    /** @type {Map<number, number>} */
    const live = new Map();
    /** @type {string[]} */
    const said = [];
    let next = 0x8000;

    const host = {
        bytes,
        guest: guestOver(bytes),
        live,
        said,
        exhausted: false,
        heap: {
            /** @param {number} size */
            allocate(size){
                if (host.exhausted)
                {
                    return 0;
                }
                const address = next;
                next += Math.max(8, size) + 8;
                live.set(address, size);
                return address;
            },
            /** @param {number} address */
            free: address=>live.delete(address),
        },
        /** @param {string} api @param {string} detail */
        divergence: (api, detail)=>said.push(`${api}: ${detail}`),
        /** @param {number} address */
        u16: address=>bytes[address] | (bytes[address + 1] << 8),
        /** @param {number} address */
        u32: address=>(bytes[address] | (bytes[address + 1] << 8)
            | (bytes[address + 2] << 16) | (bytes[address + 3] << 24)) >>> 0,
        /** @param {number} address @param {number} value */
        putU16(address, value){
            bytes[address] = value & 0xff;
            bytes[address + 1] = (value >>> 8) & 0xff;
        },
        /** @param {number} address @param {number} value */
        putU32(address, value){
            for (let index = 0; index < 4; index++)
            {
                bytes[address + index] = (value >>> (index * 8)) & 0xff;
            }
        },
        /** Lays out an OLECHAR string with its terminator. @param {number} at @param {string} text */
        putWide(at, text){
            for (let index = 0; index < text.length; index++)
            {
                host.putU16(at + index * 2, text.charCodeAt(index));
            }
            host.putU16(at + text.length * 2, 0);
        },
        /** @param {number} at @param {number} type @param {number} value */
        putVariant(at, type, value){
            bytes.fill(0, at, at + 16);
            host.putU16(at, type);
            host.putU32(at + 8, value);
        },
    };
    return host;
}

/** @type {ReturnType<typeof fakeHost>} */
let host;
/** @type {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => number | Promise<number> }>} */
let fx;

/** @param {string} name @param {number[]} args */
const call = (name, args)=>(/** @type {number} */ (fx[name].handler(args))) >>> 0;

const setUp = ()=>{
    host = fakeHost();
    fx = createAutomationFunctions(host);
};

test('error information is held once, handed over once, and absent by default', ()=>{
    setUp();
    host.putU32(SLOT, 0xdeadbeef);
    assert.equal(call('GetErrorInfo', [0, SLOT]), 1, 'S_FALSE: nothing set');
    assert.equal(host.u32(SLOT), 0, 'and the out pointer is cleared');
    assert.equal(call('SetErrorInfo', [0, 0x12340]), 0);
    assert.equal(call('GetErrorInfo', [0, SLOT]), 0);
    assert.equal(host.u32(SLOT), 0x12340);
    assert.equal(call('GetErrorInfo', [0, SLOT]), 1, 'collected once, gone');
    assert.equal(argBytesOf(fx.GetErrorInfo), 8);
    assert.equal(argBytesOf(fx.SetErrorInfo), 8);
    // ole32's errorinfo tests: the reserved word is zero or E_INVALIDARG.
    assert.equal(call('GetErrorInfo', [0xdeadbeef, SLOT]) >>> 0, 0x80070057);
    assert.equal(call('SetErrorInfo', [0xdeadbeef, 0]) >>> 0, 0x80070057);
});

test('the error slot holds a reference of its own, and Get hands it over', async()=>{
    // InstallShield's kernel sets its error object and releases both of its
    // own pointers at once; a slot that took no reference held an object
    // already gone, and the next GetErrorInfo reader called through a freed
    // vtable at address 0 (Wine's errorinfo tests count the same).
    setUp();
    const FIRST = 0x3340;
    const SECOND = 0x3380;
    const VTABLE = 0x3400;
    host.putU32(FIRST, VTABLE);
    host.putU32(SECOND, VTABLE);
    host.putU32(VTABLE + 4, 0xadd);
    host.putU32(VTABLE + 8, 0x4e1);
    /** @type {string[]} */
    const counted = [];
    /** @param {number} entry @param {number[]} args */
    const count = async(entry, args)=>{
        counted.push(`${entry === 0xadd ? 'AddRef' : 'Release'} ${args[0].toString(16)}`);
        return 0;
    };
    /** @type {any} */ (host).call = count;
    assert.equal(await fx.SetErrorInfo.handler([0, FIRST]), 0);
    assert.deepEqual(counted, ['AddRef 3340'], 'the slot takes its own');
    assert.equal(await fx.SetErrorInfo.handler([0, SECOND]), 0);
    assert.deepEqual(counted.slice(1), ['AddRef 3380', 'Release 3340'],
        'and gives back the one it held');
    assert.equal(await fx.GetErrorInfo.handler([0, SLOT]), 0);
    assert.equal(host.u32(SLOT), SECOND);
    assert.equal(counted.length, 3, 'the reader is handed the slot\'s, not another');
    assert.equal(await fx.SetErrorInfo.handler([0, FIRST]), 0);
    assert.equal(await fx.SetErrorInfo.handler([0, 0]), 0);
    assert.deepEqual(counted.slice(3), ['AddRef 3340', 'Release 3340'], 'cleared, released');
    assert.equal(await fx.GetErrorInfo.handler([0, SLOT]), 1, 'S_FALSE: nothing held');
});

test('each thread has its own error information', ()=>{
    // An installer's script engine reads the slot after each call it makes on
    // its thread; another thread's error found there failed the call.
    setUp();
    let thread = 'worker';
    /** @type {any} */ (host).callerThread = ()=>thread;
    assert.equal(call('SetErrorInfo', [0, 0x12340]), 0);
    thread = 'script';
    assert.equal(call('GetErrorInfo', [0, SLOT]), 1, 'S_FALSE: not this thread\'s');
    thread = 'worker';
    assert.equal(call('GetErrorInfo', [0, SLOT]), 0);
    assert.equal(host.u32(SLOT), 0x12340);
});

test('GetActiveObject finds no running object and clears the out pointer', ()=>{
    setUp();
    host.putU32(SLOT, 0xdeadbeef);
    assert.equal(call('GetActiveObject', [0x1000, 0, SLOT]), 0x800401e3, 'MK_E_UNAVAILABLE');
    assert.equal(host.u32(SLOT), 0);
    assert.equal(call('GetActiveObject', [0x1000, 0, 0]), 0x80070057);
    assert.equal(argBytesOf(fx.GetActiveObject), 12);
    assert.equal(OLEAUT32_ORDINALS[35], 'GetActiveObject');
});

test('a BSTR carries its byte count in front of the pointer it hands out', ()=>{
    setUp();
    host.putWide(TEXT, 'hi');
    const bstr = call('SysAllocString', [TEXT]);

    assert.notEqual(bstr, 0);
    // The four bytes before the string are its length in BYTES, and the caller
    // holds the address after them. A program reads that prefix directly, so
    // getting it wrong hands it whatever the allocator left in front.
    assert.equal(host.u32(bstr - 4), 4, 'two characters is four bytes');
    assert.equal(host.u16(bstr), 'h'.charCodeAt(0));
    assert.equal(host.u16(bstr + 2), 'i'.charCodeAt(0));
    assert.equal(host.u16(bstr + 4), 0, 'and it is terminated after the last character');
    assert.ok(host.live.has(bstr - 4), 'the block starts at the prefix, not the pointer');
});

test('length is asked in characters and in bytes, and the two differ', ()=>{
    setUp();
    host.putWide(TEXT, 'abcd');
    const bstr = call('SysAllocString', [TEXT]);

    assert.equal(call('SysStringLen', [bstr]), 4);
    assert.equal(call('SysStringByteLen', [bstr]), 8);
});

test('VarBstrCat joins by byte length, a NULL side counting as empty', ()=>{
    setUp();
    host.putWide(TEXT, 'ab');
    const left = call('SysAllocString', [TEXT]);
    host.putWide(TEXT, 'cde');
    const right = call('SysAllocString', [TEXT]);
    const OUT = TEXT + 0x100;

    assert.equal(call('VarBstrCat', [left, right, OUT]), 0);
    const joined = host.u32(OUT);
    assert.equal(call('SysStringByteLen', [joined]), 10);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(i=>host.u16(joined + i * 2)),
        [...'abcde'].map(c=>c.charCodeAt(0)).concat(0));
    assert.equal(call('VarBstrCat', [0, right, OUT]), 0);
    assert.equal(call('SysStringByteLen', [host.u32(OUT)]), 6);
    assert.equal(call('VarBstrCat', [left, right, 0]), 0x80070057);
});

test('VarBstrCmp orders as bytes without a locale and as text with one', ()=>{
    // VARCMP_LT 0, EQ 1, GT 2; a NULL or empty string comes before any other.
    setUp();
    /** @param {string} text */
    const bstr = text=>{
        host.putWide(TEXT, text);
        return call('SysAllocString', [TEXT]);
    };
    const abc = bstr('abc');
    const abd = bstr('abd');
    const ab = bstr('ab');
    const upper = bstr('ABC');
    const empty = bstr('');
    assert.equal(call('VarBstrCmp', [abc, abd, 0, 0]), 0);
    assert.equal(call('VarBstrCmp', [abd, abc, 0, 0]), 2);
    assert.equal(call('VarBstrCmp', [abc, abc, 0, 0]), 1);
    assert.equal(call('VarBstrCmp', [ab, abc, 0, 0]), 0, 'a prefix before what it begins');
    assert.equal(call('VarBstrCmp', [0, empty, 0, 0]), 1, 'NULL and empty are equal');
    assert.equal(call('VarBstrCmp', [0, abc, 0, 0]), 0);
    assert.equal(call('VarBstrCmp', [abc, empty, 0, 0]), 2);
    assert.equal(call('VarBstrCmp', [upper, abc, 0x409, 0]), 2,
        'with a locale, a small letter sorts first');
    assert.equal(call('VarBstrCmp', [upper, abc, 0x409, 1]), 1, 'unless NORM_IGNORECASE');
});

test('an embedded NUL is kept, because the length is the prefix and not a scan', ()=>{
    setUp();
    const bstr = call('SysAllocStringLen', [TEXT, 3]);
    host.putU16(bstr + 2, 0);

    assert.equal(call('SysStringLen', [bstr]), 3, 'still three characters long');
});

test('SysAllocStringLen(NULL, n) is a real string of n characters, zeroed', ()=>{
    setUp();
    host.bytes.fill(0xa5, 0x8000, 0x8100);
    const bstr = call('SysAllocStringLen', [0, 3]);

    assert.notEqual(bstr, 0, 'a NULL source allocates rather than refusing');
    assert.equal(call('SysStringLen', [bstr]), 3);
    assert.deepEqual([...host.bytes.subarray(bstr, bstr + 8)], [0, 0, 0, 0, 0, 0, 0, 0],
        'the characters and the terminator, with nothing left over from before');
});

test('SysAllocString(NULL) answers NULL rather than an empty string', ()=>{
    setUp();
    assert.equal(call('SysAllocString', [0]), 0);
    assert.equal(host.live.size, 0, 'and allocates nothing');
});

test('SysFreeString(NULL) does nothing at all', ()=>{
    setUp();
    host.putWide(TEXT, 'x');
    const bstr = call('SysAllocString', [TEXT]);

    call('SysFreeString', [0]);
    assert.equal(host.live.size, 1, 'the string that does exist is untouched');
    call('SysFreeString', [bstr]);
    assert.equal(host.live.size, 0);
});

test('SysAllocStringByteLen counts bytes, so an odd length is possible', ()=>{
    setUp();
    host.bytes.set([0x41, 0x42, 0x43], TEXT);
    const bstr = call('SysAllocStringByteLen', [TEXT, 3]);

    assert.equal(call('SysStringByteLen', [bstr]), 3);
    assert.deepEqual([...host.bytes.subarray(bstr, bstr + 3)], [0x41, 0x42, 0x43],
        'the bytes are copied as they are, not interpreted as characters');
});

test('a BSTR goes on the wire as a counted blob and comes back the same, odd and NULL too', ()=>{
    setUp();
    const FLAGS = 0x3000;
    const WIRE = 0x3101;
    const ALIGNED = 0x3104;
    const COPY = SLOT + 4;
    host.putU32(FLAGS, 0x00100002);
    host.putWide(TEXT, 'abc');
    host.putU32(SLOT, call('SysAllocString', [TEXT]));
    host.putU32(COPY, 0);

    assert.equal(call('BSTR_UserSize', [FLAGS, 1, SLOT]), 4 + 12 + 6, 'from a four-byte boundary');
    const end = call('BSTR_UserMarshal', [FLAGS, WIRE, SLOT]);
    assert.equal(end, ALIGNED + 12 + 6);
    assert.deepEqual([host.u32(ALIGNED), host.u32(ALIGNED + 4), host.u32(ALIGNED + 8)], [3, 6, 3],
        'the element count, the byte count, the element count');
    assert.equal(host.u16(ALIGNED + 12), 'a'.charCodeAt(0));
    assert.equal(call('BSTR_UserUnmarshal', [FLAGS, WIRE, COPY]), end);
    const copy = host.u32(COPY);
    assert.notEqual(copy, host.u32(SLOT), 'a string of its own');
    assert.equal(call('SysStringByteLen', [copy]), 6);
    assert.equal(host.u16(copy + 4), 'c'.charCodeAt(0));

    // An odd byte count is rounded up to whole characters on the wire and
    // kept on the way back; the string the slot held is freed.
    host.bytes.set([0x41, 0x42, 0x43], TEXT);
    host.putU32(SLOT, call('SysAllocStringByteLen', [TEXT, 3]));
    assert.equal(call('BSTR_UserSize', [FLAGS, 0, SLOT]), 12 + 4);
    call('BSTR_UserMarshal', [FLAGS, ALIGNED, SLOT]);
    assert.deepEqual([host.u32(ALIGNED), host.u32(ALIGNED + 4), host.u32(ALIGNED + 8)], [2, 3, 2]);
    call('BSTR_UserUnmarshal', [FLAGS, ALIGNED, COPY]);
    assert.ok(!host.live.has(copy - 4), 'the old copy is freed');
    assert.equal(call('SysStringByteLen', [host.u32(COPY)]), 3);

    // NULL: no elements and a byte count of all ones, and NULL again after.
    host.putU32(SLOT, 0);
    assert.equal(call('BSTR_UserSize', [FLAGS, 0, SLOT]), 12);
    assert.equal(call('BSTR_UserMarshal', [FLAGS, ALIGNED, SLOT]), ALIGNED + 12);
    assert.deepEqual([host.u32(ALIGNED), host.u32(ALIGNED + 4), host.u32(ALIGNED + 8)],
        [0, 0xffffffff, 0]);
    assert.equal(call('BSTR_UserUnmarshal', [FLAGS, ALIGNED, COPY]), ALIGNED + 12);
    assert.equal(host.u32(COPY), 0);

    host.putU32(COPY, call('SysAllocString', [TEXT]));
    const live = host.live.size;
    call('BSTR_UserFree', [FLAGS, COPY]);
    assert.equal(host.live.size, live - 1, 'freed');
    assert.equal(host.u32(COPY), 0);
});

test('a VARIANT or a SAFEARRAY is freed as the stubs ask, and marshaled as nothing out loud', ()=>{
    setUp();
    const FLAGS = 0x3000;
    const BOUNDS = 0x3010;
    host.putWide(TEXT, 'abc');
    host.putVariant(VARIANT_A, VT_BSTR, call('SysAllocString', [TEXT]));
    call('VARIANT_UserFree', [FLAGS, VARIANT_A]);
    assert.equal(host.u16(VARIANT_A), VT_EMPTY);
    assert.equal(host.live.size, 0, 'the string is freed');

    host.putU32(BOUNDS, 2);
    host.putU32(BOUNDS + 4, 0);
    host.putU32(SLOT, call('SafeArrayCreate', [VT_I4, 1, BOUNDS]));
    call('LPSAFEARRAY_UserFree', [FLAGS, SLOT]);
    assert.equal(host.live.size, 0, 'the array is destroyed');

    assert.equal(call('VARIANT_UserSize', [FLAGS, 8, VARIANT_A]), 8);
    assert.equal(call('LPSAFEARRAY_UserMarshal', [FLAGS, 0x3100, SLOT]), 0x3100);
    assert.ok(host.said.some(line=>line.includes('VARIANT_UserSize')), JSON.stringify(host.said));
    assert.ok(host.said.some(line=>line.includes('LPSAFEARRAY_UserMarshal')));
});

test('an integral type is read from a string, rounded, and refused outside its range', ()=>{
    setUp();
    const OUT = 0x3000;
    host.putWide(TEXT, '4000000000');
    assert.equal(call('VarUI4FromStr', [TEXT, 0x409, 0, OUT]), S_OK);
    assert.equal(host.u32(OUT), 4000000000);
    assert.equal(call('VarI4FromStr', [TEXT, 0x409, 0, OUT]), 0x8002000a, 'DISP_E_OVERFLOW');
    host.putWide(TEXT, ' 12.6 ');
    assert.equal(call('VarI2FromStr', [TEXT, 0x409, 0, OUT]), S_OK);
    assert.equal(host.u16(OUT), 13);
    host.putWide(TEXT, '-1');
    assert.equal(call('VarUI1FromStr', [TEXT, 0x409, 0, OUT]), 0x8002000a);
    host.putWide(TEXT, 'twelve');
    assert.equal(call('VarUI2FromStr', [TEXT, 0x409, 0, OUT]), 0x80020005, 'DISP_E_TYPEMISMATCH');
    assert.equal(argBytesOf(fx.VarUI4FromStr), 16);
    assert.equal(OLEAUT32_ORDINALS[277], 'VarUI4FromStr');
});

test('SysReAllocString replaces the string in the slot and frees the old one', ()=>{
    setUp();
    host.putWide(TEXT, 'old');
    const first = call('SysAllocString', [TEXT]);
    host.putU32(SLOT, first);

    host.putWide(TEXT, 'longer');
    assert.equal(call('SysReAllocString', [SLOT, TEXT]), 1);

    const second = host.u32(SLOT);
    assert.notEqual(second, first);
    assert.equal(call('SysStringLen', [second]), 6);
    assert.equal(host.live.has(first - 4), false, 'the old string is gone');
});

test('VarBstrFromBool spells the two booleans, and wants an out pointer', ()=>{
    setUp();
    host.putU32(SLOT, 0xdeadbeef);
    assert.equal(call('VarBstrFromBool', [0xffff, 0, 0, SLOT]) >>> 0, S_OK);
    const yes = host.u32(SLOT);
    assert.equal(host.u16(yes), 'T'.charCodeAt(0));
    assert.equal(host.u16(yes + 2), 'r'.charCodeAt(0));
    assert.equal(host.u16(yes + 8), 0, 'True is four characters, terminated');

    host.putU32(SLOT, 0xdeadbeef);
    assert.equal(call('VarBstrFromBool', [0, 0, 0, SLOT]) >>> 0, S_OK);
    const no = host.u32(SLOT);
    assert.equal(host.u16(no), 'F'.charCodeAt(0));
    assert.equal(host.u16(no + 10), 0, 'False is five characters, terminated');

    assert.equal(call('VarBstrFromBool', [0, 0, 0, 0]) >>> 0, 0x80004003, 'E_POINTER');
});

test('VarParseNumFromStr pulls a decimal string into NUMPARSE and its digits', ()=>{
    setUp();
    const NUMPARSE = 0x3000;
    const DIGITS = 0x3100;
    // LEADING_WHITE | TRAILING_WHITE | LEADING_MINUS | DECIMAL | EXPONENT
    const allowed = 0x0001 | 0x0002 | 0x0010 | 0x0100 | 0x0800;
    const parse = (/** @type {string} */ text, /** @type {number} */ flags = allowed, cDig = 30)=>{
        host.putWide(TEXT, text);
        host.putU32(NUMPARSE, cDig);
        host.putU32(NUMPARSE + 4, flags);
        const result = call('VarParseNumFromStr', [TEXT, 0x409, 0, NUMPARSE, DIGITS]);
        const count = host.u32(NUMPARSE);
        return {
            result,
            count,
            outFlags: host.u32(NUMPARSE + 8),
            used: host.u32(NUMPARSE + 12),
            pwr10: host.u32(NUMPARSE + 20) | 0,
            digits: [...host.bytes.subarray(DIGITS, DIGITS + count)],
        };
    };

    const plain = parse(' -12.50e2 ');
    assert.equal(plain.result, S_OK);
    assert.deepEqual(plain.digits, [1, 2, 5], 'the trailing zero moves into the power of ten');
    assert.equal(plain.pwr10, 1, '-12.50e2 is -125 x 10^1');
    assert.equal(plain.outFlags, 0x0001 | 0x0002 | 0x0010 | 0x0100 | 0x0800 | 0x10000);
    assert.equal(plain.used, 10);
    assert.equal(host.u32(NUMPARSE + 4), allowed, 'dwInFlags is only read');

    assert.deepEqual(parse('100').digits, [1]);
    assert.equal(parse('100').pwr10, 2);
    assert.deepEqual(parse('0').digits, [0], 'a zero is one digit');
    assert.equal(parse('0.05').pwr10, -2);

    const cut = parse('12345', allowed, 3);
    assert.deepEqual(cut.digits, [1, 2, 3]);
    assert.equal(cut.pwr10, 2);
    assert.equal(cut.outFlags & 0x20000, 0x20000, 'dropping non-zero digits is INEXACT');

    // A form the caller does not allow ends the number rather than joining it.
    const noWhite = parse(' 1', 0);
    assert.equal(noWhite.result, DISP_E_TYPEMISMATCH >>> 0);
    const stops = parse('1.5', 0);
    assert.equal(stops.result, S_OK);
    assert.equal(stops.used, 1);
    assert.equal(parse('1.5', 0x1000).result, DISP_E_TYPEMISMATCH >>> 0, 'USE_ALL wants it all');
    assert.equal(parse('abc').result, DISP_E_TYPEMISMATCH >>> 0);
    assert.equal(call('VarParseNumFromStr', [TEXT, 0x409, 0, 0, DIGITS]), E_INVALIDARG);

    const hex = parse('&HF800', 0x0040);
    assert.deepEqual([hex.result, hex.used, hex.digits], [S_OK, 6, [15, 8, 0, 0]],
        'hexadecimal digits are all kept, trailing zeros too');
    const money = parse('($1,234.5)', 0x780);
    assert.deepEqual([money.result, money.count, money.outFlags, money.used, money.pwr10],
        [S_OK, 5, 0x10780, 10, -1], 'currency, thousands and parentheses, negative');
    assert.deepEqual(parse('$&ha', 0x440).result, DISP_E_TYPEMISMATCH >>> 0,
        'never a hexadecimal currency');
    const trailing = parse('7-', 0x20);
    assert.deepEqual([trailing.outFlags, trailing.used], [0x10020, 2]);
    assert.equal(parse('\u00a07', 0x1).used, 2, 'a no-break space is white space');
});

test('VarNumFromParseNum picks the smallest type the caller allows', ()=>{
    setUp();
    const NUMPARSE = 0x3000;
    const DIGITS = 0x3100;
    const VTBIT = (/** @type {number} */ vt)=>2 ** vt;
    /** @param {number[]} digits @param {number} pwr10 @param {boolean} negative @param {number} bits */
    const make = (digits, pwr10, negative, bits)=>{
        host.bytes.fill(0, NUMPARSE, NUMPARSE + 24);
        host.putU32(NUMPARSE, digits.length);
        host.putU32(NUMPARSE + 8, negative ? 0x10000 : 0);
        host.putU32(NUMPARSE + 20, pwr10 >>> 0);
        host.bytes.set(digits, DIGITS);
        host.bytes.fill(0xa5, VARIANT_A, VARIANT_A + 16);
        return call('VarNumFromParseNum', [NUMPARSE, DIGITS, bits, VARIANT_A]);
    };
    const view = ()=>new DataView(host.bytes.buffer, VARIANT_A, 16);

    const ints = VTBIT(VT_UI1) | VTBIT(VT_I2) | VTBIT(VT_I4);
    assert.equal(make([2, 5], 0, false, ints), S_OK);
    assert.equal(host.u16(VARIANT_A), VT_UI1);
    assert.equal(host.bytes[VARIANT_A + 8], 25);

    assert.equal(make([3], 3, true, ints), S_OK);
    assert.equal(host.u16(VARIANT_A), VT_I2);
    assert.equal(view().getInt16(8, true), -3000);

    assert.equal(make([1, 5], -1, false, VTBIT(VT_I4)), S_OK, 'a fraction rounds to an integer');
    assert.equal(view().getInt32(8, true), 2);

    assert.equal(make([1, 5], -1, false, ints | VTBIT(VT_R8)), S_OK);
    assert.equal(host.u16(VARIANT_A), VT_R8);
    assert.equal(view().getFloat64(8, true), 1.5);

    assert.equal(make([1], 12, false, ints), DISP_E_OVERFLOW >>> 0);
    assert.equal(make([1], 0, false, 0), DISP_E_OVERFLOW >>> 0);
    assert.equal(call('VarNumFromParseNum', [0, DIGITS, ints, VARIANT_A]), E_INVALIDARG);
});

test('VariantInit empties the whole variant, not only its type', ()=>{
    setUp();
    host.bytes.fill(0xa5, VARIANT_A, VARIANT_A + 16);
    call('VariantInit', [VARIANT_A]);

    assert.deepEqual([...host.bytes.subarray(VARIANT_A, VARIANT_A + 16)], new Array(16).fill(0));
});

test('VariantClear frees the string a variant held and empties the type', ()=>{
    setUp();
    host.putWide(TEXT, 'held');
    const bstr = call('SysAllocString', [TEXT]);
    host.putVariant(VARIANT_A, VT_BSTR, bstr);

    assert.equal(call('VariantClear', [VARIANT_A]), S_OK);
    assert.equal(host.u16(VARIANT_A), VT_EMPTY);
    assert.equal(host.u32(VARIANT_A + 8), bstr, 'only the type changes, as Windows leaves it');
    assert.equal(host.live.has(bstr - 4), false);
});

test('VariantCopy of a string makes a second string, not a second pointer', ()=>{
    setUp();
    host.putWide(TEXT, 'shared');
    const bstr = call('SysAllocString', [TEXT]);
    host.putVariant(VARIANT_A, VT_BSTR, bstr);

    assert.equal(call('VariantCopy', [VARIANT_B, VARIANT_A]), S_OK);
    const copy = host.u32(VARIANT_B + 8);
    assert.notEqual(copy, bstr, 'the copy owns its own storage');
    assert.equal(call('SysStringLen', [copy]), 6);

    // The two are independent, which is the whole point: clearing one must not
    // leave the other pointing at a freed block.
    call('VariantClear', [VARIANT_A]);
    assert.equal(call('SysStringLen', [copy]), 6);
});

test('VariantCopy keeps a reference a reference; only CopyInd follows it', ()=>{
    setUp();
    host.putU32(SLOT, 77);
    host.putVariant(VARIANT_A, VT_I4 | VT_BYREF, SLOT);

    assert.equal(call('VariantCopy', [VARIANT_B, VARIANT_A]), S_OK);
    assert.equal(host.u16(VARIANT_B), VT_I4 | VT_BYREF);
    assert.equal(host.u32(VARIANT_B + 8), SLOT);

    assert.equal(call('VariantCopyInd', [VARIANT_B, VARIANT_A]), S_OK);
    assert.equal(host.u16(VARIANT_B), VT_I4, 'the reference is gone');
    assert.equal(host.u32(VARIANT_B + 8), 77, 'and the value is here');
});

const VT_ARRAY = 0x2000;
const DISP_E_ARRAYISLOCKED = 0x8002000d;

/**
 * A one-dimensional array of two strings, 'alpha' and 'beta', and its
 * descriptor's address.
 *
 * @returns {number}
 */
const stringArray = ()=>{
    const BOUNDS = 0x3000;
    const INDEX = 0x3040;
    host.putU32(BOUNDS, 2);
    host.putU32(BOUNDS + 4, 0);
    const psa = call('SafeArrayCreate', [VT_BSTR, 1, BOUNDS]);
    for (const [at, text] of /** @type {[number, string][]} */ ([[0, 'alpha'], [1, 'beta']]))
    {
        host.putWide(TEXT, text);
        host.putU32(INDEX, at);
        const made = call('SysAllocString', [TEXT]);
        assert.equal(call('SafeArrayPutElement', [psa, INDEX, made]), S_OK);
        call('SysFreeString', [made]); // the array took a copy
    }
    return psa;
};

/**
 * The string at `at` of an array of strings, read through SafeArrayGetElement.
 *
 * @param {number} psa @param {number} at
 */
const stringAt = (psa, at)=>{
    host.putU32(0x3040, at);
    assert.equal(call('SafeArrayGetElement', [psa, 0x3040, SLOT]), S_OK);
    const bstr = host.u32(SLOT);
    let text = '';
    for (let index = 0; index < call('SysStringLen', [bstr]); index++)
    {
        text += String.fromCharCode(host.u16(bstr + index * 2));
    }
    call('SysFreeString', [bstr]);
    return text;
};

test('VariantCopy of an array makes an array of its own, as SafeArrayCopy does, and clearing the'
    + ' source leaves the copy whole', ()=>{
    setUp();
    const original = stringArray();
    host.putVariant(VARIANT_A, VT_ARRAY | VT_BSTR, original);

    assert.equal(call('VariantCopy', [VARIANT_B, VARIANT_A]), S_OK);
    const copy = host.u32(VARIANT_B + 8);
    assert.equal(host.u16(VARIANT_B), VT_ARRAY | VT_BSTR);
    assert.notEqual(copy, original, 'not the same descriptor');
    assert.notEqual(host.u32(copy + 12), host.u32(original + 12), 'nor the same data');
    assert.equal(stringAt(copy, 0), 'alpha');

    assert.equal(call('VariantClear', [VARIANT_A]), S_OK);
    assert.equal(host.u16(VARIANT_A), VT_EMPTY);
    assert.equal(host.live.has(original), false, 'the array the variant held is destroyed');
    assert.equal(stringAt(copy, 1), 'beta', 'and what was copied out of it stands');
    assert.equal(call('VariantClear', [VARIANT_B]), S_OK);
    assert.equal(host.live.has(copy), false);
    assert.equal(host.live.size, 0, 'every string and descriptor is given back');
});

test('an element put into a copied array is not seen through the array it was copied from', ()=>{
    setUp();
    const original = stringArray();
    host.putVariant(VARIANT_A, VT_ARRAY | VT_BSTR, original);
    assert.equal(call('VariantCopy', [VARIANT_B, VARIANT_A]), S_OK);
    const copy = host.u32(VARIANT_B + 8);

    host.putWide(TEXT, 'gamma');
    host.putU32(0x3040, 0);
    const made = call('SysAllocString', [TEXT]);
    assert.equal(call('SafeArrayPutElement', [copy, 0x3040, made]), S_OK);
    call('SysFreeString', [made]);

    assert.equal(stringAt(copy, 0), 'gamma');
    assert.equal(stringAt(original, 0), 'alpha');
});

test('a NULL put into an array of strings is the empty string; into one of variants, refused', ()=>{
    // Wine's SafeArrayPutElement: the BSTR is copied by SysStringByteLen,
    // which reads NULL as empty. InstallShield 11 puts NULL strings there.
    setUp();
    const strings = stringArray();
    host.putU32(0x3040, 0);
    assert.equal(call('SafeArrayPutElement', [strings, 0x3040, 0]), S_OK);
    assert.equal(stringAt(strings, 0), '');
    assert.equal(stringAt(strings, 1), 'beta');

    host.putU32(0x3000, 1);
    host.putU32(0x3004, 0);
    const variants = call('SafeArrayCreate', [12, 1, 0x3000]);
    host.putU32(0x3040, 0);
    assert.equal(call('SafeArrayPutElement', [variants, 0x3040, 0]), E_INVALIDARG);
});

test('VariantCopy of an array reference is a reference, and clearing it destroys nothing', ()=>{
    setUp();
    const original = stringArray();
    host.putU32(SLOT, original);
    host.putVariant(VARIANT_A, VT_ARRAY | VT_BSTR | VT_BYREF, SLOT);

    assert.equal(call('VariantCopy', [VARIANT_B, VARIANT_A]), S_OK);
    assert.equal(host.u32(VARIANT_B + 8), SLOT, 'the copy points where the source did');
    assert.equal(call('VariantClear', [VARIANT_B]), S_OK);
    assert.equal(host.live.has(original - 16), true,
        'the array, its block behind the descriptor, is the owner of the reference\'s');
});

test('VariantClear leaves a locked array in its variant and says so', ()=>{
    setUp();
    const original = stringArray();
    host.putVariant(VARIANT_A, VT_ARRAY | VT_BSTR, original);
    assert.equal(call('SafeArrayLock', [original]), S_OK);

    assert.equal(call('VariantClear', [VARIANT_A]), DISP_E_ARRAYISLOCKED);
    assert.equal(host.u16(VARIANT_A), VT_ARRAY | VT_BSTR);
    assert.equal(host.u32(VARIANT_A + 8), original);

    assert.equal(call('SafeArrayUnlock', [original]), S_OK);
    assert.equal(call('VariantClear', [VARIANT_A]), S_OK);
    assert.equal(host.live.size, 0);
});

test('an array of variants is copied and cleared down to the arrays inside it', ()=>{
    setUp();
    const BOUNDS = 0x3000;
    host.putU32(BOUNDS, 1);
    host.putU32(BOUNDS + 4, 0);
    const outer = call('SafeArrayCreate', [12, 1, BOUNDS]);
    const inner = stringArray();
    host.putVariant(VARIANT_A, VT_ARRAY | VT_BSTR, inner);
    host.putU32(0x3040, 0);
    assert.equal(call('SafeArrayPutElement', [outer, 0x3040, VARIANT_A]), S_OK);
    host.putVariant(VARIANT_B, VT_ARRAY | 12, outer);

    assert.equal(call('VariantCopy', [VARIANT_A, VARIANT_B]), S_OK);
    const copy = host.u32(VARIANT_A + 8);
    const element = host.u32(copy + 12);
    assert.equal(host.u16(element), VT_ARRAY | VT_BSTR);
    assert.notEqual(host.u32(element + 8), inner, 'the array inside is a copy too');

    assert.equal(call('VariantClear', [VARIANT_B]), S_OK);
    assert.equal(host.live.has(inner), false, 'clearing the outer one destroys what it held');
    assert.equal(call('VariantClear', [VARIANT_A]), S_OK);
    assert.equal(host.live.size, 0);
});

test('a number becomes a string and reads back as the same number', ()=>{
    setUp();
    host.putVariant(VARIANT_A, VT_I4, 4294967295); // -1 as a signed long

    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_BSTR]), S_OK);
    assert.equal(host.u16(VARIANT_B), VT_BSTR);
    const bstr = host.u32(VARIANT_B + 8);
    assert.equal(call('SysStringLen', [bstr]), 2, '"-1"');

    assert.equal(call('VariantChangeType', [VARIANT_A, VARIANT_B, 0, VT_I4]), S_OK);
    assert.equal(host.u32(VARIANT_A + 8), 0xffffffff);
});

test('a boolean is minus one, not one', ()=>{
    setUp();
    host.putVariant(VARIANT_A, VT_I4, 5);

    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_BOOL]), S_OK);
    // A program tests `== VARIANT_TRUE` as readily as it tests non-zero, so a
    // boolean stored as 1 is neither true nor false to the code that asked.
    assert.equal(host.u16(VARIANT_B + 8), 0xffff);
});

test('a boolean spells itself as a number unless words were asked for', ()=>{
    setUp();
    host.putVariant(VARIANT_A, VT_BOOL, 0xffff);

    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_BSTR]), S_OK);
    assert.equal(call('SysStringLen', [host.u32(VARIANT_B + 8)]), 2, '"-1"');

    assert.equal(
        call('VariantChangeType', [VARIANT_B, VARIANT_A, VARIANT_ALPHABOOL, VT_BSTR]), S_OK);
    assert.equal(call('SysStringLen', [host.u32(VARIANT_B + 8)]), 4, '"True"');
});

test('a value that will not fit the target overflows rather than wrapping', ()=>{
    setUp();
    host.putVariant(VARIANT_A, VT_I4, 300);

    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_UI1]), DISP_E_OVERFLOW);
    assert.equal(host.u16(VARIANT_B), VT_EMPTY, 'and nothing is left in the destination');
});

test('a rounded conversion goes to nearest, a half to the even neighbour', ()=>{
    // What VarI2FromR8 answers on Windows (vartype.c): 0.5 and -0.5 are 0, 1.5
    // is 2 and -1.5 is -2 -- banker's rounding, not halves away from zero.
    setUp();
    const view = new DataView(host.bytes.buffer);
    for (const [from, to] of [[2.5, 2], [3.5, 4], [0.5, 0], [-0.5, 0], [-1.5, -2], [0.6, 1]])
    {
        host.putVariant(VARIANT_A, VT_R8, 0);
        view.setFloat64(VARIANT_A + 8, from, true);
        assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_I2]), S_OK);
        assert.equal(view.getInt16(VARIANT_B + 8, true), to, String(from));
    }
    view.setFloat64(VARIANT_A + 8, 32767.5, true);
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_I2]), DISP_E_OVERFLOW,
        'rounds to 32768, past the type');
});

test('a string that is not a number is a type mismatch, not a zero', ()=>{
    setUp();
    host.putWide(TEXT, 'banana');
    host.putVariant(VARIANT_A, VT_BSTR, call('SysAllocString', [TEXT]));

    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_I4]),
        DISP_E_TYPEMISMATCH);
});

test('a conversion may write over its own source', ()=>{
    setUp();
    host.putWide(TEXT, '42');
    host.putVariant(VARIANT_A, VT_BSTR, call('SysAllocString', [TEXT]));

    assert.equal(call('VariantChangeType', [VARIANT_A, VARIANT_A, 0, VT_I4]), S_OK);
    assert.equal(host.u16(VARIANT_A), VT_I4);
    assert.equal(host.u32(VARIANT_A + 8), 42, 'read before the destination was freed');
});

test('a NULL variant is rejected rather than written through', ()=>{
    setUp();
    assert.equal(call('VariantClear', [0]), E_INVALIDARG);
    assert.equal(call('VariantCopy', [0, VARIANT_A]), E_INVALIDARG);
    assert.equal(call('VariantChangeType', [VARIANT_B, 0, 0, VT_I4]), E_INVALIDARG);
});

/** Two objects in guest memory, `a` and `b`, and a vtable each. */
const OBJECT_A = 0x6000;
const OBJECT_B = 0x6010;

/**
 * Functions whose calls into the guest are written down: each object's
 * AddRef and Release is an entry of its own, so the log says which object
 * was counted which way, in the order it happened.
 *
 * @returns {string[]}
 */
const counting = ()=>{
    setUp();
    /** @type {Map<number, { name: string, object: number }>} */
    const entries = new Map();
    for (const [object, name] of /** @type {[number, string][]} */ ([[OBJECT_A, 'a'],
        [OBJECT_B, 'b']]))
    {
        const vtable = object + 0x100;
        host.putU32(object, vtable);
        host.putU32(vtable + 4, 0xa0000 + object);
        host.putU32(vtable + 8, 0xb0000 + object);
        entries.set(0xa0000 + object, { name: `AddRef ${name}`, object });
        entries.set(0xb0000 + object, { name: `Release ${name}`, object });
    }
    /** @type {string[]} */
    const calls = [];
    fx = createAutomationFunctions({
        ...host,
        /** @param {number} entry @param {any[]} args */
        call: (entry, args)=>{
            const called = entries.get(entry);
            assert.ok(called, `0x${entry.toString(16)} is no AddRef or Release`);
            assert.deepEqual(args, [called.object], 'this is the object called');
            calls.push(called.name);
            return Promise.resolve(0);
        },
    });
    return calls;
};

/** @param {string} name @param {number[]} args */
const settled = async(name, args)=>(await fx[name].handler(args)) >>> 0;

test('VariantClear gives back the reference a variant held, through the object\'s Release',
    async()=>{
        const calls = counting();
        host.putVariant(VARIANT_A, VT_UNKNOWN, OBJECT_A);
        assert.equal(await settled('VariantClear', [VARIANT_A]), S_OK);
        assert.equal(host.u16(VARIANT_A), VT_EMPTY);
        assert.deepEqual(calls, ['Release a']);

        host.putVariant(VARIANT_A, VT_UNKNOWN, 0);
        assert.equal(await settled('VariantClear', [VARIANT_A]), S_OK);
        host.putVariant(VARIANT_A, VT_UNKNOWN | VT_BYREF, SLOT);
        assert.equal(await settled('VariantClear', [VARIANT_A]), S_OK);
        assert.deepEqual(calls, ['Release a'], 'a null pointer or a reference owns nothing');
    });

test('a copy of a variant holds a reference of its own, and the one it replaced is given back',
    async()=>{
        const calls = counting();
        host.putVariant(VARIANT_A, VT_UNKNOWN, OBJECT_A);
        host.putVariant(VARIANT_B, VT_UNKNOWN, OBJECT_B);
        assert.equal(await settled('VariantCopy', [VARIANT_B, VARIANT_A]), S_OK);
        assert.equal(host.u32(VARIANT_B + 8), OBJECT_A);
        assert.deepEqual(calls, ['AddRef a', 'Release b']);

        calls.length = 0;
        host.putVariant(VARIANT_B, VT_EMPTY, 0);
        assert.equal(await settled('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_UNKNOWN]),
            S_OK);
        assert.equal(await settled('VariantCopyInd', [VARIANT_B, VARIANT_A]), S_OK);
        assert.deepEqual(calls, ['AddRef a', 'AddRef a', 'Release a'],
            'a conversion and VariantCopyInd copy as VariantCopy does');
    });

test('a variant copied or converted onto itself keeps the count it had', async()=>{
    const calls = counting();
    host.putVariant(VARIANT_A, VT_UNKNOWN, OBJECT_A);
    assert.equal(await settled('VariantCopy', [VARIANT_A, VARIANT_A]), S_OK);
    assert.equal(await settled('VariantCopyInd', [VARIANT_A, VARIANT_A]), S_OK);
    assert.deepEqual(calls, []);
    assert.equal(await settled('VariantChangeType', [VARIANT_A, VARIANT_A, 0, VT_UNKNOWN]), S_OK);
    assert.deepEqual(calls, ['AddRef a', 'Release a'], 'taken before it is given back');
    assert.equal(host.u32(VARIANT_A + 8), OBJECT_A);
});

test('a SAFEARRAY holds a reference to every interface in it, as its elements or in its variants',
    async()=>{
        const calls = counting();
        const BOUNDS = 0x3000;
        const INDEX = 0x3040;
        host.putU32(BOUNDS, 2);
        host.putU32(BOUNDS + 4, 0);
        const interfaces = call('SafeArrayCreate', [VT_UNKNOWN, 1, BOUNDS]);
        host.putU32(INDEX, 0);
        assert.equal(await settled('SafeArrayPutElement', [interfaces, INDEX, OBJECT_A]), S_OK);
        assert.equal(await settled('SafeArrayPutElement', [interfaces, INDEX, OBJECT_B]), S_OK);
        assert.deepEqual(calls, ['AddRef a', 'AddRef b', 'Release a'], 'put over another');
        host.putU32(INDEX, 1);
        assert.equal(await settled('SafeArrayPutElement', [interfaces, INDEX, 0]), S_OK,
            'NULL empties a slot');
        host.putU32(INDEX, 0);
        calls.length = 0;
        assert.equal(await settled('SafeArrayGetElement', [interfaces, INDEX, SLOT]), S_OK);
        assert.equal(host.u32(SLOT), OBJECT_B);
        assert.equal(await settled('SafeArrayCopy', [interfaces, SLOT]), S_OK);
        const copy = host.u32(SLOT);
        assert.deepEqual(calls, ['AddRef b', 'AddRef b'], 'what is got and what is copied');
        calls.length = 0;
        assert.equal(await settled('SafeArrayDestroy', [interfaces]), S_OK);
        assert.equal(await settled('SafeArrayDestroy', [copy]), S_OK);
        assert.deepEqual(calls, ['Release b', 'Release b']);

        calls.length = 0;
        const variants = call('SafeArrayCreate', [12, 1, BOUNDS]);
        host.putVariant(VARIANT_A, VT_UNKNOWN, OBJECT_A);
        host.putU32(INDEX, 1);
        assert.equal(await settled('SafeArrayPutElement', [variants, INDEX, VARIANT_A]), S_OK);
        assert.equal(await settled('SafeArrayDestroy', [variants]), S_OK);
        assert.deepEqual(calls, ['AddRef a', 'Release a']);
    });

test('without a way into guest code a reference is left as it was, and that is reported', ()=>{
    setUp();
    host.putVariant(VARIANT_A, VT_UNKNOWN, 0x4444);

    assert.equal(call('VariantClear', [VARIANT_A]), S_OK);
    assert.equal(host.u16(VARIANT_A), VT_EMPTY);
    // Accepting a call and not doing all of it is the defect class that shows
    // up as behaviour rather than as an error, so it has to be said out loud.
    assert.ok(host.said.some(line=>line.includes('not counted')),
        `nothing reported the missing Release: ${JSON.stringify(host.said)}`);
});

test('an exhausted heap fails the allocation instead of answering a bad pointer', ()=>{
    setUp();
    host.putWide(TEXT, 'x');
    host.exhausted = true;

    assert.equal(call('SysAllocString', [TEXT]), 0);
    assert.equal(call('SysReAllocString', [SLOT, TEXT]), 0, 'and the slot is left alone');
    assert.equal(host.u32(SLOT), 0);
});

test('every ordinal names a function this library actually has', ()=>{
    setUp();
    // A program of this era imports oleaut32 by number alone -- there is no
    // name in its import table -- so an ordinal pointing at nothing is a call
    // that binds and then jumps into nowhere with nothing to name it.
    for (const [ordinal, name] of Object.entries(OLEAUT32_ORDINALS))
    {
        assert.ok(name in fx, `ordinal ${ordinal} names ${name}, which is not implemented`);
    }
});

test('the property frame is refused out loud, with the stack it was pushed', ()=>{
    setUp();
    // Imported by number and never by name, so nothing in a program's import
    // table would say which call this is. Declared all the same: the loader's
    // stub for an unclaimed ordinal pops nothing, and eleven arguments left on
    // the stack corrupt the caller from there on.
    assert.equal(argBytesOf(fx.OleCreatePropertyFrame), 44);
    assert.equal(call('OleCreatePropertyFrame', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
        0x80004001, 'E_NOTIMPL, which a caller checks');
    assert.ok(host.said.some(line=>line.includes('OleCreatePropertyFrame')),
        `nothing reported the refusal: ${JSON.stringify(host.said)}`);
});

test('the ordinals are the ones a real oleaut32 exports', ()=>{
    // Read off a real export directory. A wrong number here binds a call to a
    // different function and nothing anywhere would say so.
    assert.equal(OLEAUT32_ORDINALS[2], 'SysAllocString');
    assert.equal(OLEAUT32_ORDINALS[6], 'SysFreeString');
    assert.equal(OLEAUT32_ORDINALS[7], 'SysStringLen');
    assert.equal(OLEAUT32_ORDINALS[8], 'VariantInit');
    assert.equal(OLEAUT32_ORDINALS[9], 'VariantClear');
    assert.equal(OLEAUT32_ORDINALS[12], 'VariantChangeType');
    // The SafeArray block: a program that imports 15 wants an array made,
    // and one bound to the dimension count instead corrupts its stack.
    assert.equal(OLEAUT32_ORDINALS[15], 'SafeArrayCreate');
    assert.equal(OLEAUT32_ORDINALS[16], 'SafeArrayDestroy');
    assert.equal(OLEAUT32_ORDINALS[17], 'SafeArrayGetDim');
    assert.equal(OLEAUT32_ORDINALS[18], 'SafeArrayGetElemsize');
    assert.equal(OLEAUT32_ORDINALS[19], 'SafeArrayGetUBound');
    assert.equal(OLEAUT32_ORDINALS[20], 'SafeArrayGetLBound');
    assert.equal(OLEAUT32_ORDINALS[21], 'SafeArrayLock');
    assert.equal(OLEAUT32_ORDINALS[22], 'SafeArrayUnlock');
    assert.equal(OLEAUT32_ORDINALS[23], 'SafeArrayAccessData');
    assert.equal(OLEAUT32_ORDINALS[24], 'SafeArrayUnaccessData');
    assert.equal(OLEAUT32_ORDINALS[25], 'SafeArrayGetElement');
    assert.equal(OLEAUT32_ORDINALS[26], 'SafeArrayPutElement');
    assert.equal(OLEAUT32_ORDINALS[27], 'SafeArrayCopy');
    assert.equal(OLEAUT32_ORDINALS[28], 'DispGetParam');
    assert.equal(OLEAUT32_ORDINALS[29], 'DispGetIDsOfNames');
    assert.equal(OLEAUT32_ORDINALS[40], 'SafeArrayRedim');
    assert.equal(OLEAUT32_ORDINALS[147], 'VariantChangeTypeEx');
    assert.equal(OLEAUT32_ORDINALS[149], 'SysStringByteLen');
    // The user marshal routines a MIDL-made proxy imports by number.
    assert.equal(OLEAUT32_ORDINALS[283], 'BSTR_UserSize');
    assert.equal(OLEAUT32_ORDINALS[286], 'BSTR_UserFree');
    assert.equal(OLEAUT32_ORDINALS[290], 'VARIANT_UserFree');
    assert.equal(OLEAUT32_ORDINALS[294], 'LPSAFEARRAY_UserFree');
    assert.equal(OLEAUT32_ORDINALS[184], 'SystemTimeToVariantTime');
    assert.equal(OLEAUT32_ORDINALS[318], 'VarCat');
    assert.equal(OLEAUT32_ORDINALS[150], 'SysAllocStringByteLen');
    assert.equal(OLEAUT32_ORDINALS[161], 'LoadTypeLib');
    assert.equal(OLEAUT32_ORDINALS[163], 'RegisterTypeLib');
    assert.equal(OLEAUT32_ORDINALS[417], 'OleCreatePropertyFrame');
});

test('without a volume or vtables no type library loads, and the pointer says so', ()=>{
    setUp();
    host.putWide(TEXT, 'C:\\lib.tlb');
    host.putU32(SLOT, 0xdeadbeef);
    assert.equal(call('LoadTypeLib', [TEXT, SLOT]) | 0, 0x80029c4a | 0);
    assert.equal(host.u32(SLOT), 0);
    host.putU32(SLOT, 0xdeadbeef);
    assert.equal(call('LoadRegTypeLib', [TEXT, 1, 0, 0, SLOT]) | 0, 0x8002801d | 0);
    assert.equal(host.u32(SLOT), 0);
    assert.equal(call('RegisterTypeLib', [0x1234, TEXT, 0]) | 0, 0x80070057 | 0);
    assert.equal(argBytesOf(fx.LoadTypeLib), 8);
    assert.equal(argBytesOf(fx.LoadTypeLibEx), 12);
    assert.equal(argBytesOf(fx.LoadRegTypeLib), 20);
    assert.equal(argBytesOf(fx.RegisterTypeLib), 12);
    assert.equal(argBytesOf(fx.UnRegisterTypeLib), 20);
});

/** An MSFT type library, as a .tlb file holds it. */
const FIXTURE_LIBRARY = new Uint8Array(
    readFileSync(new URL('./msft-typelib.bin', import.meta.url)));

/**
 * The fixture library, on a one-file volume, with a hive and a publisher.
 *
 * @param {string} [where]  The one file's path. @param {Uint8Array} [content]  Its bytes.
 */
function libraryHost(where = 'c:\\lib\\engine.tlb', content = undefined){
    const base = fakeHost();
    // This host exercises file reads through its own program heap.
    delete base.guest.run;
    const bytes = content ?? FIXTURE_LIBRARY;
    /** @type {{ object: any, id: string }[]} */
    const published = [];
    /** @type {string[]} */
    const opened = [];
    const hive = createHive();
    return {
        ...base,
        hive,
        published,
        opened,
        files: {
            /** @param {string} path */
            stat: path=>(path.toLowerCase() === where
                ? { exists: true, isDirectory: false, size: bytes.length }
                : { exists: false, isDirectory: false, size: 0 }),
            /** @param {string} path */
            open: path=>{
                opened.push(path);
                return { path };
            },
            /** @param {any} node @param {number} offset @param {number} length */
            read: (node, offset, length)=>(opened.length % 2 === 0
                ? Promise.resolve(bytes.subarray(offset, offset + length))
                : bytes.subarray(offset, offset + length)),
            /** @type {import('../kernel32/vfs.js').NamedFiles['readInto']} */
            readInto(node, offset, length, put){
                return readIntoBy(this.read)(node, offset, length, put);
            },
            close: ()=>{},
        },
        vtables: {
            /** @param {any} object @param {string} id */
            publish: (object, id)=>{
                published.push({ object, id });
                return 0x7000 + published.length * 16;
            },
        },
        call: ()=>Promise.resolve(0),
    };
}

test('LoadTypeLib reads a library an executable carries as its TYPELIB resource', async()=>{
    // A COM server names its own image to register its library: the library
    // is resource TYPELIB 1 inside it, and \\N after the path names another.
    const rsrc = buildResources([{ type: 'TYPELIB',
        names: [{ name: 1, langs: [{ lang: 0, data: [...FIXTURE_LIBRARY] }] }] }]);
    const lib = libraryHost('c:\\lib\\kernel.exe', buildImage(rsrc).bytes);
    const fns = createAutomationFunctions(lib);
    lib.putWide(TEXT, 'C:\\lib\\kernel.exe');
    assert.equal(await fns.LoadTypeLib.handler([TEXT, SLOT]), 0);
    assert.equal(lib.published[0].id, IID_ITYPELIB);
    lib.putWide(TEXT, 'C:\\lib\\kernel.exe\\2');
    assert.equal(await fns.LoadTypeLib.handler([TEXT, SLOT]) | 0, 0x80029c4a | 0,
        'no second library in it: TYPE_E_CANTLOADLIBRARY');
});

test('LoadTypeLib reads the directory and selected library, even on a delayed volume', async()=>{
    const names = Array.from({ length: 100 }, (_, i)=>({
        name: i + 3, langs: [{ lang: 0, data: [0] }],
    }));
    const rsrc = buildResources([{ type: 'TYPELIB', names: [...names,
        { name: 2, langs: [{ lang: 0, data: [...FIXTURE_LIBRARY] }] },
        { name: 1, langs: [{ lang: 0, data: Array(131072).fill(9) }] },
    ] }]);
    const image = buildImage(rsrc).bytes;
    const lib = libraryHost('c:\\lib\\app.exe', image);
    const stat = lib.files.stat;
    lib.files.stat = path=>({ ...stat(path), size: 512 << 20 });
    const read = lib.files.read;
    let total = 0;
    let closed = 0;
    lib.files.close = ()=>{ closed++; };
    lib.files.read = (node, start, length)=>{
        total += length;
        assert.ok(start + length <= image.length - 131072, 'no bytes of the other library');
        return read(node, start, length);
    };
    const fns = createAutomationFunctions(lib);
    lib.putWide(TEXT, 'C:\\lib\\app.exe\\2');
    for (let pass = 1; pass <= 2; pass++)
    {
        total = 0;
        const hr = fns.LoadTypeLib.handler([TEXT, SLOT]);
        assert.equal(hr instanceof Promise, pass === 2);
        assert.equal(await hr, 0);
        assert.ok(total < FIXTURE_LIBRARY.length + 32768);
        assert.equal(closed, pass);
        assert.equal(lib.opened.length, pass);
        assert.equal(lib.published[pass - 1].id, IID_ITYPELIB);
    }
});

test('LoadTypeLib opens a numeric file name only once, without stripping the name', ()=>{
    const lib = libraryHost('c:\\lib\\3');
    Reflect.deleteProperty(lib.files, 'readInto');
    lib.putWide(TEXT, 'C:\\lib\\3');
    assert.equal(createAutomationFunctions(lib).LoadTypeLib.handler([TEXT, SLOT]), 0);
    assert.deepEqual(lib.opened, ['C:\\lib\\3']);
});

test('LoadTypeLib closes once on a failed or short read and on heap exhaustion', async()=>{
    for (const mode of ['throw', 'reject', 'short', 'full'])
    {
        const lib = libraryHost();
        let closed = 0;
        lib.files.close = ()=>{ closed++; };
        lib.files.readInto = (node, start, length, put)=>{
            put(FIXTURE_LIBRARY.subarray(0, 8), 0);
            if (mode === 'throw')
            {
                throw new Error('read');
            }
            return mode === 'reject' ? Promise.reject(new Error('read')) : 8;
        };
        if (mode === 'full')
        {
            lib.heap.allocate = ()=>0;
        }
        lib.putWide(TEXT, 'C:\\lib\\engine.tlb');
        lib.putU32(SLOT, 123);
        const hr = await createAutomationFunctions(lib).LoadTypeLib.handler([TEXT, SLOT]);
        assert.equal(hr | 0, (mode === 'full' ? 0x8007000e : 0x80029c4a) | 0);
        assert.equal(lib.u32(SLOT), 0);
        assert.equal(closed, 1);
        assert.equal(lib.live.size, 0);
    }
});

test('LoadTypeLib reads the file off the volume, and the library registers and loads back',
    async()=>{
        const lib = libraryHost();
        const fns = createAutomationFunctions(lib);
        lib.putWide(TEXT, 'C:\\lib\\engine.tlb');
        assert.equal(fns.LoadTypeLib.handler([TEXT, SLOT]), 0);
        const pointer = lib.u32(SLOT);
        assert.equal(pointer, 0x7010);
        assert.equal(lib.published[0].id, IID_ITYPELIB);
        assert.equal(lib.opened.length, 1, 'read once, whole');

        assert.equal(fns.RegisterTypeLib.handler([pointer, TEXT, 0]), 0);
        const root = /** @type {any} */ (lib.hive.root(HKEY_CLASSES_ROOT));
        const version = lib.hive.open(root, 'TypeLib\\{94636247-BC39-4B8B-A728-2D1FBEBFA76A}\\1.0');
        assert.ok(version, 'the version key, in hex');
        const text = (/** @type {Uint8Array} */ data)=>String.fromCharCode(
            ...data.subarray(0, data.indexOf(0)));
        assert.equal(text(/** @type {any} */ (lib.hive.getValue(version, '')).data),
            'InstallShield Professional Setup Kernel 7.0');
        const win32 = /** @type {any} */ (lib.hive.open(version, '0\\win32'));
        assert.equal(text(/** @type {any} */ (lib.hive.getValue(win32, '')).data),
            'C:\\lib\\engine.tlb');
        assert.equal(text(/** @type {any} */ (lib.hive.getValue(
            /** @type {any} */ (lib.hive.open(version, 'HELPDIR')), '')).data), 'C:\\lib');
        assert.equal(text(/** @type {any} */ (lib.hive.getValue(
            /** @type {any} */ (lib.hive.open(version, 'FLAGS')), '')).data), '0');
        // An [oleautomation] interface goes to the universal marshaler, with
        // the library that describes it; one that is neither that nor dual
        // needs a proxy of its own, which a library cannot provide.
        const media = /** @type {any} */ (lib.hive.open(root,
            'Interface\\{91814EBF-B5F0-11D2-80B9-00104B1F6CEA}'));
        const valueOf = (/** @type {string} */ path, name = '')=>text(/** @type {any} */ (
            lib.hive.getValue(/** @type {any} */ (lib.hive.open(media, path)), name)).data);
        assert.equal(text(/** @type {any} */ (lib.hive.getValue(media, '')).data), 'ISetupMedia');
        assert.equal(valueOf('ProxyStubClsid32'), '{00020424-0000-0000-C000-000000000046}');
        assert.equal(valueOf('TypeLib'), '{94636247-BC39-4B8B-A728-2D1FBEBFA76A}');
        assert.equal(valueOf('TypeLib', 'Version'), '1.0');
        assert.equal(lib.hive.open(root, 'Interface\\{F4817E4B-04B6-11D3-8862-00C04F72F303}'),
            null, 'ISetupServiceProvider is not carried');

        // Loaded back by GUID and version, through a read that arrives later.
        lib.bytes.set(Uint8Array.from([0x47, 0x62, 0x63, 0x94, 0x39, 0xbc, 0x8b, 0x4b,
            0xa7, 0x28, 0x2d, 0x1f, 0xbe, 0xbf, 0xa7, 0x6a]), 0x3000);
        const loading = fns.LoadRegTypeLib.handler([0x3000, 1, 0, 0, SLOT]);
        assert.ok(loading instanceof Promise, 'parked on the bytes');
        assert.equal(await loading, 0);
        assert.equal(lib.u32(SLOT), 0x7020, 'a second library object');
        assert.equal(lib.live.size, 0, 'the path string made for the load is freed');
        assert.equal(/** @type {number} */ (fns.LoadRegTypeLib.handler([0x3000, 2, 0, 0, SLOT])) | 0,
            0x8002801d | 0, 'only the registered version');

        assert.equal(fns.UnRegisterTypeLib.handler([0x3000, 1, 0, 0, 1]), 0);
        assert.equal(lib.hive.open(root, 'TypeLib\\{94636247-BC39-4B8B-A728-2D1FBEBFA76A}'), null);
        assert.equal(fns.UnRegisterTypeLib.handler([0x3000, 1, 0, 0, 1]) | 0, 0x8002801d | 0);
        assert.equal(/** @type {number} */ (fns.LoadRegTypeLib.handler([0x3000, 1, 0, 0, SLOT])) | 0,
            0x8002801d | 0);

        lib.putWide(TEXT, 'C:\\lib\\missing.tlb');
        assert.equal(/** @type {number} */ (fns.LoadTypeLib.handler([TEXT, SLOT])) | 0,
            0x80029c4a | 0);
        assert.equal(lib.u32(SLOT), 0);
        assert.ok(lib.said.some(line=>line.includes('missing.tlb')));
    });

test('a library registered from a path in the upper half of the ANSI page loads back from it',
    async()=>{
        // The registry keeps a string in the ANSI page, where 0x80 is the euro
        // sign: the path RegisterTypeLib keeps is in that page, and
        // LoadRegTypeLib reads it back in that page, so it names the same file.
        const lib = libraryHost();
        const original = lib.files;
        lib.files = { ...original,
            stat: (/** @type {string} */ path)=>original.stat(path.replace('\u20ac', '')) };
        const fns = createAutomationFunctions(lib);
        lib.putWide(TEXT, 'C:\\lib\u20ac\\engine.tlb');
        assert.equal(fns.LoadTypeLib.handler([TEXT, SLOT]), 0);
        assert.equal(fns.RegisterTypeLib.handler([lib.u32(SLOT), TEXT, 0]), 0);
        const root = /** @type {any} */ (lib.hive.root(HKEY_CLASSES_ROOT));
        const win32 = /** @type {any} */ (lib.hive.open(root,
            'TypeLib\\{94636247-BC39-4B8B-A728-2D1FBEBFA76A}\\1.0\\0\\win32'));
        assert.deepEqual([.../** @type {any} */ (lib.hive.getValue(win32, '')).data
            .subarray(6, 8)], [0x80, 0x5c]);

        lib.bytes.set(Uint8Array.from([0x47, 0x62, 0x63, 0x94, 0x39, 0xbc, 0x8b, 0x4b,
            0xa7, 0x28, 0x2d, 0x1f, 0xbe, 0xbf, 0xa7, 0x6a]), 0x3000);
        assert.equal(await fns.LoadRegTypeLib.handler([0x3000, 1, 0, 0, SLOT]), 0);
        assert.ok(lib.opened.at(-1)?.includes('\u20ac'), 'the file it was registered from');
    });

test('LoadTypeLibEx registers when asked to, and DispGetIDsOfNames reaches a type', async()=>{
    const lib = libraryHost();
    const fns = createAutomationFunctions(lib);
    lib.putWide(TEXT, 'C:\\lib\\engine.tlb');
    assert.equal(fns.LoadTypeLibEx.handler([TEXT, 2, SLOT]), 0, 'REGKIND_NONE');
    const root = /** @type {any} */ (lib.hive.root(HKEY_CLASSES_ROOT));
    assert.equal(lib.hive.open(root, 'TypeLib\\{94636247-BC39-4B8B-A728-2D1FBEBFA76A}'), null,
        'the library is not registered yet');
    // The fake volume's second read arrives later, so the registration waits.
    assert.equal(await fns.LoadTypeLibEx.handler([TEXT, 1, SLOT]), 0, 'REGKIND_REGISTER');
    assert.ok(lib.hive.open(root, 'TypeLib\\{94636247-BC39-4B8B-A728-2D1FBEBFA76A}\\1.0'));

    // A type of the library, then a name looked up through the flat entry.
    const library = lib.u32(SLOT);
    const record = lib.published.find(entry=>entry.id === IID_ITYPELIB && entry.object);
    assert.ok(record);
    const getTypeInfo = record.object.interfaceFor(IID_ITYPELIB).methods
        .find((/** @type {any} */ m)=>m.name === 'GetTypeInfo');
    assert.equal(getTypeInfo.invoke(record.object, [33, SLOT]), 0);
    const typeInfo = lib.u32(SLOT);
    assert.notEqual(typeInfo, library);
    lib.putWide(0x3000, 'Count');
    lib.putU32(0x3100, 0x3000);
    assert.equal(fns.DispGetIDsOfNames.handler([typeInfo, 0x3100, 1, 0x3200]), 0);
    assert.equal(lib.u32(0x3200), 1);
    assert.equal(fns.DispGetIDsOfNames.handler([0x4444, 0x3100, 1, 0x3200]) | 0, 0x80070057 | 0,
        'not a type information this library gave out');
});

test('a SAFEARRAY is read off its descriptor, locked, and copied whole', ()=>{
    setUp();
    // Two dimensions: [1..3] outer, [0..1] inner, of 4-byte elements.
    const psa = 0x3000;
    host.putU16(psa, 2);
    host.putU16(psa + 2, 0x80); // FADF_HAVEVARTYPE
    host.putU32(psa + 4, 4);
    host.putU32(psa + 8, 0);
    host.putU32(psa + 12, 0x3100);
    host.putU32(psa + 16, 2);
    host.putU32(psa + 20, 0);
    host.putU32(psa + 24, 3);
    host.putU32(psa + 28, 1);
    for (let index = 0; index < 6; index++)
    {
        host.putU32(0x3100 + index * 4, 100 + index);
    }
    assert.equal(call('SafeArrayGetDim', [psa]), 2);
    assert.equal(call('SafeArrayGetElemsize', [psa]), 4);
    assert.equal(call('SafeArrayGetUBound', [psa, 1, SLOT]), 0);
    assert.equal(host.u32(SLOT), 3, 'dimension 1 is the outer one, bound last');
    assert.equal(call('SafeArrayGetLBound', [psa, 1, SLOT]), 0);
    assert.equal(host.u32(SLOT), 1);
    assert.equal(call('SafeArrayGetUBound', [psa, 2, SLOT]), 0);
    assert.equal(host.u32(SLOT), 1);
    assert.equal(call('SafeArrayGetUBound', [psa, 3, SLOT]) | 0, 0x8002000b | 0, 'DISP_E_BADINDEX');
    assert.equal(call('SafeArrayGetDim', [0]), 0);

    assert.equal(call('SafeArrayLock', [psa]), 0);
    assert.equal(call('SafeArrayLock', [psa]), 0);
    assert.equal(host.u32(psa + 8), 2);
    assert.equal(call('SafeArrayUnlock', [psa]), 0);
    assert.equal(call('SafeArrayUnlock', [psa]), 0);
    assert.equal(call('SafeArrayUnlock', [psa]) | 0, 0x8000ffff | 0, 'E_UNEXPECTED below zero');
    assert.equal(call('SafeArrayLock', [0]) | 0, 0x80070057 | 0);

    host.putU32(psa + 8, 1);
    assert.equal(call('SafeArrayCopy', [psa, SLOT]), 0);
    const copy = host.u32(SLOT);
    assert.notEqual(copy, 0);
    assert.equal(host.u16(copy), 2);
    assert.equal(host.u32(copy + 8), 0, 'the copy is unlocked');
    const data = host.u32(copy + 12);
    assert.notEqual(data, 0x3100, 'its own data');
    assert.deepEqual([...Array(6)].map((_, i)=>host.u32(data + i * 4)),
        [100, 101, 102, 103, 104, 105]);
    assert.deepEqual([host.u32(copy + 16), host.u32(copy + 24)], [2, 3]);
    host.putU32(SLOT, 0xdeadbeef);
    assert.equal(call('SafeArrayCopy', [0, SLOT]), S_OK, 'no array copies as none');
    assert.equal(host.u32(SLOT), 0);
});

test('an array of strings is copied string by string', ()=>{
    setUp();
    const psa = 0x3000;
    host.putU16(psa, 1);
    host.putU16(psa + 2, 0x100); // FADF_BSTR
    host.putU32(psa + 4, 4);
    host.putU32(psa + 12, 0x3100);
    host.putU32(psa + 16, 2);
    host.putU32(psa + 20, 0);
    host.putWide(TEXT, 'one');
    const one = call('SysAllocString', [TEXT]);
    host.putU32(0x3100, one);
    host.putU32(0x3104, 0);
    assert.equal(call('SafeArrayCopy', [psa, SLOT]), 0);
    const data = host.u32(host.u32(SLOT) + 12);
    const copied = host.u32(data);
    assert.notEqual(copied, one, 'a new string');
    assert.equal(call('SysStringLen', [copied]), 3);
    assert.equal(host.u32(data + 4), 0, 'NULL stays NULL');
});

test('DispGetParam picks the positional argument and converts it', ()=>{
    setUp();
    // Two positional arguments after one named one: [named, second, first].
    const params = 0x3000;
    host.putU32(params, 0x3100);
    host.putU32(params + 4, 0x3200);
    host.putU32(params + 8, 3);
    host.putU32(params + 12, 1);
    host.putVariant(0x3100, VT_I4, 9);
    host.putVariant(0x3110, VT_I4, 200);
    host.putVariant(0x3120, VT_I4, 100);
    host.putVariant(VARIANT_A, 0, 0);
    assert.equal(call('DispGetParam', [params, 0, VT_BSTR, VARIANT_A, SLOT]), 0);
    assert.equal(host.u16(VARIANT_A), VT_BSTR);
    assert.equal(call('SysStringLen', [host.u32(VARIANT_A + 8)]), 3, '"100"');
    assert.equal(call('DispGetParam', [params, 1, VT_I4, VARIANT_A, SLOT]), 0);
    assert.equal(host.u32(VARIANT_A + 8), 200);
    host.putU32(SLOT, 0);
    assert.equal(call('DispGetParam', [params, 2, VT_I4, VARIANT_A, SLOT]) | 0, 0x80020004 | 0,
        'DISP_E_PARAMNOTFOUND: the named one does not count');
    host.putVariant(0x3110, VT_UNKNOWN, 0x5555);
    assert.equal(call('DispGetParam', [params, 1, VT_I4, VARIANT_A, SLOT]) | 0, 0x80020005 | 0);
    assert.equal(host.u32(SLOT), 1, 'which argument was wrong');
});

test('CreateErrorInfo hands out an object with one reference', ()=>{
    const lib = libraryHost();
    const fns = createAutomationFunctions(lib);
    assert.equal(fns.CreateErrorInfo.handler([SLOT]), 0);
    assert.notEqual(lib.u32(SLOT), 0);
    assert.equal(lib.published[0].id, '{22F03340-547D-101B-8E65-08002B2BD119}');
    assert.equal(fns.CreateErrorInfo.handler([0]) | 0, 0x80070057 | 0);
    setUp();
    assert.equal(call('CreateErrorInfo', [SLOT]) | 0, 0x8007000e | 0, 'nowhere to put one');
    assert.equal(host.u32(SLOT), 0);
});

test('a SAFEARRAY is made, filled, read back and destroyed', ()=>{
    setUp();
    const BOUNDS = 0x3000;
    const INDICES = 0x3040;
    const VALUE = 0x3080;
    // Two dimensions, the leftmost first as the caller names them: [2..3] x [0..2].
    host.putU32(BOUNDS, 2);
    host.putU32(BOUNDS + 4, 2);
    host.putU32(BOUNDS + 8, 3);
    host.putU32(BOUNDS + 12, 0);
    const psa = call('SafeArrayCreate', [3, 2, BOUNDS]);
    assert.notEqual(psa, 0);
    assert.equal(call('SafeArrayGetDim', [psa]), 2);
    assert.equal(call('SafeArrayGetElemsize', [psa]), 4);
    assert.equal(call('SafeArrayGetLBound', [psa, 1, SLOT]), 0);
    assert.equal(host.u32(SLOT), 2, 'dimension 1 is the leftmost');
    assert.equal(call('SafeArrayGetUBound', [psa, 2, SLOT]), 0);
    assert.equal(host.u32(SLOT), 2);

    for (let outer = 2; outer <= 3; outer++)
    {
        for (let inner = 0; inner <= 2; inner++)
        {
            host.putU32(INDICES, outer);
            host.putU32(INDICES + 4, inner);
            host.putU32(VALUE, outer * 10 + inner);
            assert.equal(call('SafeArrayPutElement', [psa, INDICES, VALUE]), 0);
        }
    }
    // The leftmost index varies fastest in memory.
    assert.equal(call('SafeArrayAccessData', [psa, SLOT]), 0);
    const data = host.u32(SLOT);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(index=>host.u32(data + index * 4)),
        [20, 30, 21, 31, 22, 32]);
    assert.equal(call('SafeArrayDestroy', [psa]) | 0, 0x8002000d | 0, 'locked by the access');
    assert.equal(call('SafeArrayUnaccessData', [psa]), 0);
    host.putU32(INDICES, 3);
    host.putU32(INDICES + 4, 1);
    assert.equal(call('SafeArrayGetElement', [psa, INDICES, VALUE]), 0);
    assert.equal(host.u32(VALUE), 31);
    host.putU32(INDICES + 4, 3);
    assert.equal(call('SafeArrayGetElement', [psa, INDICES, VALUE]) | 0, 0x8002000b | 0,
        'DISP_E_BADINDEX');
    assert.equal(call('SafeArrayDestroy', [psa]), 0);
    assert.equal(host.live.has(psa), false);
    assert.equal(host.live.has(data), false);

    // Strings: the array owns copies, and a caller gets a copy of its own.
    host.putU32(BOUNDS, 2);
    host.putU32(BOUNDS + 4, 0);
    const strings = call('SafeArrayCreate', [8, 1, BOUNDS]);
    host.putWide(TEXT, 'hello');
    const bstr = call('SysAllocString', [TEXT]);
    host.putU32(INDICES, 1);
    assert.equal(call('SafeArrayPutElement', [strings, INDICES, bstr]), 0);
    assert.equal(call('SafeArrayGetElement', [strings, INDICES, VALUE]), 0);
    const got = host.u32(VALUE);
    assert.notEqual(got, bstr, 'a copy');
    assert.equal(host.u32(got - 4), 10, 'five characters, in bytes');
    assert.equal(host.u16(got), 'h'.charCodeAt(0));
    host.putU32(INDICES, 0);
    assert.equal(call('SafeArrayGetElement', [strings, INDICES, VALUE]), 0);
    assert.equal(host.u32(VALUE), 0, 'an element never put is NULL');
    assert.equal(call('SafeArrayDestroy', [strings]), 0);
    assert.ok(host.live.has(got - 4), 'what the caller got is its own');
    assert.ok(host.live.has(bstr - 4), 'and so is what it put');

    // Redimensioned: the last elements go, then room is made for more.
    host.putU32(BOUNDS, 3);
    host.putU32(BOUNDS + 4, 0);
    const grown = call('SafeArrayCreate', [8, 1, BOUNDS]);
    host.putWide(TEXT, 'kept');
    host.putU32(INDICES, 1);
    assert.equal(call('SafeArrayPutElement', [grown, INDICES, call('SysAllocString', [TEXT])]), 0);
    host.putU32(INDICES, 2);
    assert.equal(call('SafeArrayPutElement', [grown, INDICES, call('SysAllocString', [TEXT])]), 0);
    const blocks = host.live.size;
    host.putU32(BOUNDS, 2);
    assert.equal(call('SafeArrayRedim', [grown, BOUNDS]), 0);
    assert.equal(host.live.size, blocks - 1, 'the dropped string was freed');
    host.putU32(BOUNDS, 5);
    assert.equal(call('SafeArrayRedim', [grown, BOUNDS]), 0);
    assert.equal(call('SafeArrayGetUBound', [grown, 1, SLOT]), 0);
    assert.equal(host.u32(SLOT), 4);
    host.putU32(INDICES, 1);
    assert.equal(call('SafeArrayGetElement', [grown, INDICES, VALUE]), 0);
    assert.equal(host.u16(host.u32(VALUE)), 'k'.charCodeAt(0), 'the kept one is still there');
    host.putU32(INDICES, 4);
    assert.equal(call('SafeArrayGetElement', [grown, INDICES, VALUE]), 0);
    assert.equal(host.u32(VALUE), 0, 'the new ones are empty');
    assert.equal(call('SafeArrayDestroy', [grown]), 0);

    assert.equal(call('SafeArrayCreate', [0x1234, 1, BOUNDS]), 0, 'no such element type');
    assert.equal(call('SafeArrayDestroy', [0]), 0, 'NULL is nothing to destroy');
    // A pointer a program never set, as Wine's wbemprox:query hands one: what lies there says it
    // has more bounds than there is memory after it, and is locked. It is left as it lies.
    const stray = 0x10000 - 64;
    const lies = Array.from({ length: 16 }, (_, index)=>stray + index * 4);
    lies.forEach(at=>host.putU32(at, 0xfefefefe));
    assert.equal(call('SafeArrayDestroy', [stray]) | 0, 0x8002000d | 0);
    assert.ok(lies.every(at=>host.u32(at) === 0xfefefefe));
});

test('the argument list of each entry is the one the guest pushed', ()=>{
    setUp();
    // stdcall: the callee pops, so a wrong count leaves the stack misaligned
    // and the caller returns into rubbish -- a crash with nothing to point at.
    const expected = {
        SysAllocString: 4, SysAllocStringLen: 8, SysAllocStringByteLen: 8,
        SysReAllocString: 8, SysReAllocStringLen: 12, SysFreeString: 4,
        SysStringLen: 4, SysStringByteLen: 4,
        BSTR_UserSize: 12, BSTR_UserMarshal: 12, BSTR_UserUnmarshal: 12, BSTR_UserFree: 8,
        VARIANT_UserSize: 12, VARIANT_UserMarshal: 12, VARIANT_UserUnmarshal: 12,
        VARIANT_UserFree: 8,
        LPSAFEARRAY_UserSize: 12, LPSAFEARRAY_UserMarshal: 12, LPSAFEARRAY_UserUnmarshal: 12,
        LPSAFEARRAY_UserFree: 8,
        VariantInit: 4, VariantClear: 4, VariantCopy: 8, VariantCopyInd: 8,
        VariantChangeType: 16, VariantChangeTypeEx: 20,
        SafeArrayGetDim: 4, SafeArrayGetElemsize: 4, SafeArrayGetUBound: 12,
        SafeArrayGetLBound: 12, SafeArrayLock: 4, SafeArrayUnlock: 4, SafeArrayCopy: 8,
        SafeArrayCreate: 12, SafeArrayDestroy: 4, SafeArrayGetElement: 12,
        SafeArrayPutElement: 12, SafeArrayAccessData: 8, SafeArrayUnaccessData: 4,
        SafeArrayRedim: 8,
        DispGetParam: 20, DispGetIDsOfNames: 16, CreateErrorInfo: 4,
    };
    for (const [name, argBytes] of Object.entries(expected))
    {
        assert.equal(argBytesOf(fx[name]), argBytes, name);
    }
});

test('VarRound keeps an integer type, rounds a real one and takes a string as a double', ()=>{
    setUp();
    const IN = 0x3000;
    const OUT = 0x3020;
    const view = new DataView(host.bytes.buffer);
    host.putVariant(IN, 11, 0xffff);
    assert.equal(call('VarRound', [IN, 0, OUT]), S_OK);
    assert.deepEqual([host.u16(OUT), view.getInt16(OUT + 8, true)], [2, -1], 'BOOL to I2');
    host.putVariant(IN, 5, 0);
    view.setFloat64(IN + 8, -1.23456, true);
    assert.equal(call('VarRound', [IN, 3, OUT]), S_OK);
    assert.deepEqual([host.u16(OUT), view.getFloat64(OUT + 8, true)], [5, -1.235]);
    host.putVariant(IN, 1, 0);
    assert.equal(call('VarRound', [IN, 0, OUT]), S_OK);
    assert.equal(host.u16(OUT), 1, 'NULL stays NULL');
    assert.equal(call('VarRound', [IN, -1, OUT]), 0x80070057);
    host.putVariant(IN, 9, 0);
    assert.equal(call('VarRound', [IN, 0, OUT]), 0x80020008, 'an interface is no number');
});

test('VarCmp orders numbers, text and null; VarCat joins what it can spell', ()=>{
    setUp();
    const L = 0x3000;
    const R = 0x3020;
    const OUT = 0x3040;
    host.putVariant(L, 3, 2);
    host.putVariant(R, 2, 3);
    assert.equal(call('VarCmp', [L, R, 0, 0]), 0, 'LT');
    host.putVariant(R, 1, 0);
    assert.equal(call('VarCmp', [L, R, 0, 0]), 3, 'NULL');
    host.putVariant(R, 6, 20000);
    assert.equal(call('VarCmp', [L, R, 0, 0]), 1, 'two and two currency units are equal');

    host.putVariant(L, 11, 0xffff);
    host.putVariant(R, 3, 7);
    assert.equal(call('VarCat', [L, R, OUT]), S_OK);
    const bstr = host.u32(OUT + 8);
    assert.equal(host.u16(OUT), 8);
    assert.deepEqual([0, 1, 2, 3, 4].map(i=>String.fromCharCode(host.u16(bstr + i * 2))),
        ['T', 'r', 'u', 'e', '7']);
    host.putVariant(L, 1, 0);
    host.putVariant(R, 1, 0);
    assert.equal(call('VarCat', [L, R, OUT]), S_OK);
    assert.equal(host.u16(OUT), 1, 'null only when both are');
});

test('the currency and decimal conversions carry exact values', ()=>{
    setUp();
    const view = new DataView(host.bytes.buffer);
    assert.equal(call('VarCyFromI4', [-3, 0x3000]), S_OK);
    assert.equal(view.getBigInt64(0x3000, true), -30000n);
    assert.equal(call('VarR8FromCy', [view.getUint32(0x3000, true),
        view.getUint32(0x3004, true), 0x3010]), S_OK);
    assert.equal(view.getFloat64(0x3010, true), -3);
    view.setFloat64(0x3020, 1.5, true);
    assert.equal(call('VarDecFromR8', [view.getUint32(0x3020, true),
        view.getUint32(0x3024, true), 0x3030]), S_OK);
    assert.deepEqual([host.bytes[0x3032], view.getUint32(0x3038, true)], [1, 15]);
    assert.equal(call('VarR8FromDec', [0x3030, 0x3040]), S_OK);
    assert.equal(view.getFloat64(0x3040, true), 1.5);
    host.putWide(0x3050, ' -2.5 ');
    assert.equal(call('VarR8FromStr', [0x3050, 0, 0, 0x3060]), S_OK);
    assert.equal(view.getFloat64(0x3060, true), -2.5);
    host.putWide(0x3050, 'x');
    assert.equal(call('VarR8FromStr', [0x3050, 0, 0, 0x3060]), 0x80020005);
});

/** A BSTR's characters, by the length in its prefix. @param {number} bstr */
const bstrText = bstr=>{
    const units = host.u32(bstr - 4) / 2;
    return String.fromCharCode(...Array.from({ length: units }, (_, i)=>host.u16(bstr + i * 2)));
};

test('the operators read their variants out of guest memory and write the answer whole', ()=>{
    setUp();
    const L = 0x3000;
    const R = 0x3020;
    const OUT = 0x3040;
    const view = new DataView(host.bytes.buffer);
    host.putVariant(L, VT_I4, 4);
    host.putVariant(R, VT_I2, 2);
    host.bytes.fill(0xcc, OUT, OUT + 16);
    assert.equal(call('VarAdd', [L, R, OUT]), S_OK);
    assert.deepEqual([host.u16(OUT), host.u32(OUT + 8), host.u32(OUT + 12)], [VT_I4, 6, 0]);

    host.putVariant(L, VT_I2, -2);
    assert.equal(call('VarMul', [L, R, L]), S_OK, 'the result may be an operand');
    assert.deepEqual([host.u16(L), view.getInt16(L + 8, true), host.u16(L + 10)],
        [VT_I2, -4, 0], 'a short takes its two bytes and no more');

    // VarDiv follows a reference, to a value or to a variant; VarAdd, VarSub
    // and VarMul take none, as Windows does not.
    host.putU32(0x3100, 40);
    host.putVariant(L, VT_BYREF | VT_I4, 0x3100);
    host.putVariant(0x3110, VT_R8, 0);
    view.setFloat64(0x3118, 0.5, true);
    host.putVariant(R, VT_BYREF | types.VT_VARIANT, 0x3110);
    assert.equal(call('VarDiv', [L, R, OUT]), S_OK);
    assert.deepEqual([host.u16(OUT), view.getFloat64(OUT + 8, true)], [VT_R8, 80]);
    assert.equal(call('VarNot', [L, OUT]), S_OK);
    assert.deepEqual([host.u16(OUT), host.u32(OUT + 8) | 0], [VT_I4, -41]);
    assert.equal(call('VarSub', [L, R, OUT]), types.DISP_E_BADVARTYPE);
    host.putVariant(L, VT_BYREF | VT_I4, 0xfff00);
    assert.equal(call('VarNot', [L, OUT]), DISP_E_TYPEMISMATCH,
        'a reference into nothing is refused, not followed into a fault');

    // Two strings are joined into a string of the result's own.
    host.putWide(TEXT, '12');
    host.putVariant(L, VT_BSTR, call('SysAllocString', [TEXT]));
    host.putVariant(R, VT_BSTR, call('SysAllocString', [TEXT]));
    assert.equal(call('VarAdd', [L, R, OUT]), S_OK);
    assert.equal(host.u16(OUT), VT_BSTR);
    assert.equal(bstrText(host.u32(OUT + 8)), '1212');
    assert.equal(call('VarDiv', [L, R, OUT]), S_OK);
    assert.deepEqual([host.u16(OUT), view.getFloat64(OUT + 8, true)], [VT_R8, 1]);

    // A string a program never allocated -- characters with no length before
    // them -- reads to its terminator, as Windows converts it.
    host.putU32(TEXT - 4, 0xfffffff0);
    host.putWide(TEXT, '-1');
    host.putVariant(L, VT_BSTR, TEXT);
    assert.equal(call('VarNeg', [L, OUT]), S_OK);
    assert.deepEqual([host.u16(OUT), view.getFloat64(OUT + 8, true)], [VT_R8, 1]);

    assert.equal(argBytesOf(fx.VarAdd), 12);
    assert.equal(argBytesOf(fx.VarXor), 12);
    assert.equal(argBytesOf(fx.VarNeg), 8);
    assert.equal(argBytesOf(fx.VarNot), 8);
    assert.equal(call('VarAdd', [0, R, OUT]), E_INVALIDARG);
    assert.equal(call('VarNot', [L, 0]), E_INVALIDARG);
});

test('a CY or a DECIMAL answer is written as the variant holds it', ()=>{
    setUp();
    const L = 0x3000;
    const R = 0x3020;
    const OUT = 0x3040;
    const view = new DataView(host.bytes.buffer);
    host.putVariant(L, types.VT_CY, 0);
    view.setBigInt64(L + 8, 47110000n, true);
    host.putVariant(R, VT_UI1, 9);
    assert.equal(call('VarMul', [L, R, OUT]), S_OK);
    assert.deepEqual([host.u16(OUT), view.getBigInt64(OUT + 8, true)], [types.VT_CY, 423990000n]);

    // -4.2 as a DECIMAL: its scale and sign share the variant's reserved word.
    host.bytes.fill(0, R, R + 16);
    host.putU16(R, types.VT_DECIMAL);
    host.bytes[R + 2] = 1;
    host.bytes[R + 3] = 0x80;
    host.putU32(R + 8, 42);
    host.putVariant(L, VT_I4, -11);
    assert.equal(call('VarAdd', [L, R, OUT]), S_OK);
    assert.equal(host.u16(OUT), types.VT_DECIMAL);
    assert.equal(call('VarR8FromDec', [OUT, 0x3080]), S_OK);
    assert.equal(view.getFloat64(0x3080, true), -15.2);

    assert.equal(call('VarNeg', [R, OUT]), S_OK);
    assert.deepEqual([host.u16(OUT), host.bytes[OUT + 2], host.bytes[OUT + 3],
        host.u32(OUT + 8)], [types.VT_DECIMAL, 1, 0, 42], 'the sign turned, the digits kept');
});

test('a failure sets only the result\'s type, and each refusal is the one Windows gives', ()=>{
    setUp();
    const L = 0x3000;
    const R = 0x3020;
    const OUT = 0x3040;
    host.putVariant(L, VT_UNKNOWN, 100);
    host.putVariant(R, VT_EMPTY, 0);
    host.putVariant(OUT, VT_I4, 1231);
    assert.equal(call('VarMod', [L, R, OUT]), DISP_E_TYPEMISMATCH);
    assert.deepEqual([host.u16(OUT), host.u32(OUT + 8)], [VT_EMPTY, 1231]);

    host.putVariant(L, VT_I4, 1);
    host.putVariant(R, VT_BYREF | VT_I4, 0);
    assert.equal(call('VarAdd', [L, R, OUT]), types.DISP_E_BADVARTYPE, 'a reference to nothing');
    assert.equal(call('VarNot', [R, OUT]), DISP_E_TYPEMISMATCH, 'VarNot answers it otherwise');
    for (const [declared, hr] of [[VT_ARRAY | VT_I4, DISP_E_TYPEMISMATCH],
        [types.VT_RESERVED | VT_I4, types.DISP_E_BADVARTYPE],
        [types.VT_VECTOR | VT_I4, types.DISP_E_BADVARTYPE], [24, types.DISP_E_BADVARTYPE],
        [types.VT_I1, types.DISP_E_BADVARTYPE]])
    {
        host.putVariant(R, declared, 1);
        assert.equal(call('VarSub', [L, R, OUT]), hr, `VARTYPE 0x${declared.toString(16)}`);
    }
    host.putVariant(R, VT_I4, 0);
    assert.equal(call('VarDiv', [L, R, OUT]), types.DISP_E_DIVBYZERO);
    assert.equal(call('VarIdiv', [L, R, OUT]), types.DISP_E_DIVBYZERO);
});

test('SafeArrayPtrOfIndex answers where an element lives, with or without a lock', ()=>{
    setUp();
    const BOUNDS = 0x3000;
    const INDICES = 0x3020;
    const OUT = 0x3030;
    // Five shorts from 1 by two from 23: the leftmost index varies fastest.
    host.putU32(BOUNDS, 5);
    host.putU32(BOUNDS + 4, 1);
    host.putU32(BOUNDS + 8, 2);
    host.putU32(BOUNDS + 12, 23);
    const psa = call('SafeArrayCreate', [VT_I2, 2, BOUNDS]);
    const data = host.u32(psa + 12);
    host.putU32(INDICES, 3);
    host.putU32(INDICES + 4, 24);
    assert.equal(call('SafeArrayPtrOfIndex', [psa, INDICES, OUT]), S_OK);
    assert.equal(host.u32(OUT), data + (2 + 5) * 2);
    assert.equal(host.u32(psa + 8), 0, 'no lock taken');

    host.putU32(INDICES, 6);
    host.putU32(OUT, 0x1234);
    assert.equal(call('SafeArrayPtrOfIndex', [psa, INDICES, OUT]), 0x8002000b, 'BADINDEX');
    assert.equal(host.u32(OUT), 0x1234, 'and nothing written');
    host.putU32(INDICES, 1);
    host.putU32(INDICES + 4, 22);
    assert.equal(call('SafeArrayPtrOfIndex', [psa, INDICES, OUT]), 0x8002000b);
    assert.equal(call('SafeArrayPtrOfIndex', [0, INDICES, OUT]), E_INVALIDARG);
    assert.equal(call('SafeArrayPtrOfIndex', [psa, 0, OUT]), E_INVALIDARG);
    assert.equal(call('SafeArrayPtrOfIndex', [psa, INDICES, 0]), E_INVALIDARG);
    assert.equal(argBytesOf(fx.SafeArrayPtrOfIndex), 12);
});

test('the string conversions read English, and refuse what holds no value', ()=>{
    setUp();
    const OUT = 0x3000;
    const view = new DataView(host.bytes.buffer);
    host.putWide(TEXT, '1.5');
    assert.equal(call('VarR4FromStr', [TEXT, 0x409, 0, OUT]), S_OK);
    assert.equal(view.getFloat32(OUT, true), 1.5);
    host.putWide(TEXT, '1e39');
    assert.equal(call('VarR4FromStr', [TEXT, 0x409, 0, OUT]), DISP_E_OVERFLOW);

    host.putWide(TEXT, '$1,234.00005');
    assert.equal(call('VarCyFromStr', [TEXT, 0x409, 0, OUT]), S_OK);
    assert.equal(view.getBigInt64(OUT, true), 12340000n, 'a half to the even place');
    host.putWide(TEXT, '922337203685478');
    assert.equal(call('VarCyFromStr', [TEXT, 0x409, 0, OUT]), DISP_E_OVERFLOW);

    host.putWide(TEXT, '#TRUE#');
    assert.equal(call('VarBoolFromStr', [TEXT, 0x409, 0, OUT]), S_OK);
    assert.equal(view.getInt16(OUT, true), -1);
    host.putWide(TEXT, 'Yes');
    assert.equal(call('VarBoolFromStr', [TEXT, 0x409, 0, OUT]), DISP_E_TYPEMISMATCH);

    host.putWide(TEXT, '2 January, 1970 6:00 PM');
    assert.equal(call('VarDateFromStr', [TEXT, 0x409, 0, OUT]), S_OK);
    assert.equal(view.getFloat64(OUT, true), 25570.75);

    // A missing string is no number, as Windows answers, for every one of them.
    for (const name of ['VarR8FromStr', 'VarR4FromStr', 'VarI4FromStr', 'VarCyFromStr',
        'VarBoolFromStr', 'VarDateFromStr'])
    {
        assert.equal(call(name, [0, 0x409, 0, OUT]), DISP_E_TYPEMISMATCH, name);
        assert.equal(call(name, [TEXT, 0x409, 0, 0]), E_INVALIDARG, name);
        assert.equal(argBytesOf(fx[name]), 16, name);
    }
    host.putWide(TEXT, '');
    assert.equal(call('VarI4FromStr', [TEXT, 0x409, 0, OUT]), DISP_E_TYPEMISMATCH,
        'an empty string is no zero');
    host.putWide(TEXT, '1,5');
    host.said.length = 0;
    assert.equal(call('VarR8FromStr', [TEXT, 0x40c, 0, OUT]), S_OK);
    assert.equal(view.getFloat64(OUT, true), 15, 'read as English');
    assert.ok(host.said.some(line=>line.includes('1036')), JSON.stringify(host.said));
});

test('a date with no year is this year by the guest\'s clock, and refused without one', ()=>{
    host = fakeHost();
    fx = createAutomationFunctions({ ...host, systemTimeMs: ()=>Date.UTC(2009, 5, 1) });
    host.putWide(TEXT, 'Jan 2');
    assert.equal(call('VarDateFromStr', [TEXT, 0x409, 0, 0x3000]), S_OK);
    assert.equal(new DataView(host.bytes.buffer).getFloat64(0x3000, true), 39815);

    setUp();
    host.putWide(TEXT, 'Jan 2');
    assert.equal(call('VarDateFromStr', [TEXT, 0x409, 0, 0x3000]), DISP_E_TYPEMISMATCH);
    assert.ok(host.said.some(line=>line.includes('clock')), JSON.stringify(host.said));
});

test('a currency and a date are spelled in English, into a BSTR of the caller\'s', ()=>{
    setUp();
    const view = new DataView(host.bytes.buffer);
    assert.equal(call('VarBstrFromCy', [15000, 0, 0x409, 0, SLOT]), S_OK);
    assert.equal(bstrText(host.u32(SLOT)), '1.5');
    assert.equal(call('VarBstrFromCy', [-15000, -1, 0x409, 0, SLOT]), S_OK);
    assert.equal(bstrText(host.u32(SLOT)), '-1.5');

    view.setFloat64(0x3000, 3.34, true);
    const [low, high] = [view.getUint32(0x3000, true), view.getUint32(0x3004, true)];
    assert.equal(call('VarBstrFromDate', [low, high, 0x409, 0, SLOT]), S_OK);
    assert.equal(bstrText(host.u32(SLOT)), '1/2/1900 8:09:36 AM');
    assert.equal(call('VarBstrFromDate', [low, high, 0x409, 2, SLOT]), S_OK);
    assert.equal(bstrText(host.u32(SLOT)), '1/2/1900', 'VAR_DATEVALUEONLY');
    view.setFloat64(0x3000, 2958466, true);
    assert.equal(call('VarBstrFromDate', [view.getUint32(0x3000, true),
        view.getUint32(0x3004, true), 0x409, 0, SLOT]), E_INVALIDARG, 'no such day');
    assert.equal(call('VarBstrFromDate', [low, high, 0x409, 0, 0]), 0x80004003, 'E_POINTER');
    assert.equal(argBytesOf(fx.VarBstrFromCy), 20);
    assert.equal(argBytesOf(fx.VarBstrFromDate), 20);
});

test('a string becomes a boolean as VarBoolFromStr reads one', ()=>{
    setUp();
    host.putWide(TEXT, 'True');
    host.putVariant(VARIANT_A, VT_BSTR, call('SysAllocString', [TEXT]));
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_BOOL]), S_OK);
    assert.equal(host.u16(VARIANT_B + 8), 0xffff);
});

test('the operators and conversions are bound to the ordinals Windows gives them', ()=>{
    const expected = {
        74: 'VarR4FromStr', 94: 'VarDateFromStr', 104: 'VarCyFromStr', 113: 'VarBstrFromCy',
        114: 'VarBstrFromDate', 125: 'VarBoolFromStr', 141: 'VarAdd', 142: 'VarAnd',
        143: 'VarDiv', 148: 'SafeArrayPtrOfIndex', 153: 'VarIdiv', 155: 'VarMod', 156: 'VarMul',
        157: 'VarOr', 159: 'VarSub', 167: 'VarXor', 173: 'VarNeg', 174: 'VarNot',
    };
    for (const [ordinal, name] of Object.entries(expected))
    {
        assert.equal(OLEAUT32_ORDINALS[Number(ordinal)], name, ordinal);
    }
});

test('DispCallFunc pushes each argument as its type occupies the stack', async()=>{
    setUp();
    /** @type {{ entry: number, args: number[] }[]} */
    const seen = [];
    fx = createAutomationFunctions({
        ...host,
        /** @param {number} entry @param {any[]} args */
        call: (entry, args)=>{
            seen.push({ entry, args });
            return Promise.resolve(0x1234);
        },
    });
    const object = 0x2000;
    host.putU32(object, 0x2100);
    host.putU32(0x2100 + 12, 0x77000);
    const TYPES = 0x2200;
    const POINTERS = 0x2300;
    const I4 = 0x2400;
    const R8 = 0x2410;
    const RESULT = 0x2500;
    host.bytes.set([3, 0, 5, 0], TYPES);
    host.putU32(POINTERS, I4);
    host.putU32(POINTERS + 4, R8);
    host.putU32(I4 + 8, 42);
    host.putU32(R8 + 8, 0x11111111);
    host.putU32(R8 + 12, 0x22222222);
    assert.equal(argBytesOf(fx.DispCallFunc), 32);
    assert.equal(await settled('DispCallFunc', [object, 12, 4, 3, 2, TYPES, POINTERS, RESULT]), 0);
    assert.deepEqual(seen, [{ entry: 0x77000, args: [object, 42, 0x11111111, 0x22222222] }]);
    assert.equal(host.bytes[RESULT], 3, 'VT_I4');
    assert.equal(new DataView(host.bytes.buffer).getUint32(RESULT + 8, true), 0x1234);

    assert.equal(await settled('DispCallFunc', [0, 0x55000, 4, 0, 0, 0, 0, 0]), 0,
        'no instance: oVft is the function');
    assert.deepEqual(seen[1], { entry: 0x55000, args: [] });
    assert.equal(call('DispCallFunc', [0, 0x55000, 4, 5, 0, 0, 0, RESULT]), 0x80020008,
        'a double comes back in ST0, which the call does not hand over: DISP_E_BADVARTYPE');
    assert.equal(OLEAUT32_ORDINALS[146], 'DispCallFunc');
    assert.equal(OLEAUT32_ORDINALS[420], 'OleCreateFontIndirect');
    assert.equal(argBytesOf(fx.OleCreateFontIndirect), 12);
});

/**
 * A double, or a 64-bit integer, as the two stack words it is passed in.
 *
 * @param {number | bigint} value
 */
const words = value=>{
    const view = new DataView(new ArrayBuffer(8));
    if (typeof value === 'bigint')
    {
        view.setBigInt64(0, value, true);
    }
    else
    {
        view.setFloat64(0, value, true);
    }
    return [view.getUint32(0, true), view.getUint32(4, true)];
};

/** @param {number} address */
const i64At = address=>new DataView(host.bytes.buffer).getBigInt64(address, true);

test('Var<to>From<from> rounds a half to even, overflows past the range, and wraps a boolean', ()=>{
    setUp();
    const OUT = 0x3000;
    assert.equal(call('VarI1FromR8', [...words(-128.5), OUT]), S_OK);
    assert.equal(host.bytes[OUT], 0x80);
    assert.equal(call('VarI1FromR8', [...words(127.5), OUT]), DISP_E_OVERFLOW);
    assert.equal(call('VarI4FromR8', [...words(2.5), OUT]), S_OK);
    assert.equal(host.u32(OUT), 2);
    assert.equal(call('VarUI1FromI1', [-1, OUT]), DISP_E_OVERFLOW);
    // A boolean is not range-checked: it wraps into the narrower type.
    assert.equal(call('VarUI1FromBool', [0xffff, OUT]), S_OK);
    assert.equal(host.bytes[OUT], 255);
    assert.equal(call('VarUI4FromBool', [0x8000, OUT]), S_OK);
    assert.equal(host.u32(OUT), 0xffff8000);
    assert.equal(call('VarI8FromStr', [TEXT, 0x409, 0, OUT]), DISP_E_TYPEMISMATCH, 'no string yet');
    host.putWide(TEXT, '-9223372036854775808');
    assert.equal(call('VarI8FromStr', [TEXT, 0x409, 0, OUT]), S_OK);
    assert.equal(i64At(OUT), -(1n << 63n));
    assert.equal(argBytesOf(fx.VarI2FromR8), 12);
    assert.equal(argBytesOf(fx.VarI2FromDec), 8);
    assert.equal(argBytesOf(fx.VarDecFromStr), 16);
    assert.equal(OLEAUT32_ORDINALS[58], 'VarI4FromUI1');
    assert.equal(OLEAUT32_ORDINALS[283 - 1], 'VarUI4FromDec');
});

test('a CY is made from a double as the x87 multiplies, and an I8 short of its limit', ()=>{
    setUp();
    const OUT = 0x3000;
    assert.equal(call('VarCyFromR8', [...words(-461168601842738.8125), OUT]), S_OK);
    assert.equal(BigInt.asUintN(64, i64At(OUT)), 0xbfffffffffffff23n);
    assert.equal(call('VarCyFromR4', [new Uint32Array(new Float32Array([-0.00005]).buffer)[0],
        OUT]), S_OK);
    assert.equal(i64At(OUT), 0n);
    assert.equal(call('VarCyFromI8', [...words(-922337203685477n), OUT]), DISP_E_OVERFLOW);
    assert.equal(call('VarCyFromI8', [...words(-922337203685476n), OUT]), S_OK);
    assert.equal(call('VarCyFromUI8', [...words(922337203685477n), OUT]), S_OK);
    // A negative CY becomes an I8 one below its whole part.
    assert.equal(call('VarI8FromCy', [...words(-1280000n), OUT]), S_OK);
    assert.equal(i64At(OUT), -129n);
    assert.equal(call('VarI8FromCy', [...words(5000n), OUT]), S_OK);
    assert.equal(i64At(OUT), 0n);
});

test('a DECIMAL from a boolean is -1, its sign is worked unchecked, and rounding keeps it', ()=>{
    setUp();
    const IN = 0x3000;
    const OUT = 0x3020;
    assert.equal(call('VarDecFromBool', [5, OUT]), S_OK);
    assert.deepEqual([host.bytes[OUT + 3], host.u32(OUT + 8)], [0x80, 1]);
    host.bytes.fill(0, IN, IN + 16);
    assert.equal(call('VarDecNeg', [IN, OUT]), S_OK);
    assert.equal(host.bytes[OUT + 3], 0x80, 'zero negated is negative zero');
    host.bytes[IN + 3] = 0x7f;
    host.putU32(IN + 8, 1);
    assert.equal(call('VarDecNeg', [IN, OUT]), S_OK);
    assert.equal(host.bytes[OUT + 3], 0xff);
    assert.equal(call('VarDecAbs', [IN, OUT]), S_OK);
    assert.equal(host.bytes[OUT + 3], 0x7f);
    host.bytes[IN + 2] = 1;
    host.bytes[IN + 3] = 0x80;
    assert.equal(call('VarDecRound', [IN, 0, OUT]), S_OK);
    assert.deepEqual([host.bytes[OUT + 2], host.bytes[OUT + 3], host.u32(OUT + 8)], [0, 0x80, 0]);
    assert.equal(call('VarDecRound', [IN, -1, OUT]), E_INVALIDARG);
    host.bytes[IN + 2] = 29;
    assert.equal(call('VarI4FromDec', [IN, OUT]), E_INVALIDARG);
});

test('VarCy* work exactly on the four places, and Int and Fix cut down and towards zero', ()=>{
    setUp();
    const OUT = 0x3000;
    assert.equal(call('VarCyMul', [...words(5000n), ...words(-6000n), OUT]), S_OK);
    assert.equal(i64At(OUT), -3000n);
    assert.equal(call('VarCyMul', [...words(9223372036854760000n), ...words(200000000n), OUT]),
        DISP_E_OVERFLOW);
    assert.equal(call('VarCyInt', [...words(-1n), OUT]), S_OK);
    assert.equal(i64At(OUT), -10000n);
    assert.equal(call('VarCyFix', [...words(-19999n), OUT]), S_OK);
    assert.equal(i64At(OUT), -10000n);
    assert.equal(call('VarCyRound', [...words(5568n), 2, OUT]), S_OK);
    assert.equal(i64At(OUT), 5600n);
    assert.equal(call('VarCyCmpR8', [...words(10000n), ...words(2), OUT]), 0, 'VARCMP_LT');
    assert.equal(call('VarR8Round', [...words(0.5568), -1, OUT]), E_INVALIDARG);
});

test('a float is spelled to seven digits and a double to fifteen, E+ past them', ()=>{
    setUp();
    const OUT = 0x3000;
    /** @param {string} name @param {number[]} args */
    const spelled = (name, args)=>{
        assert.equal(call(name, [...args, 0x409, 0, OUT]), S_OK);
        const bstr = host.u32(OUT);
        return String.fromCharCode(...new Uint16Array(host.bytes.slice(bstr,
            bstr + host.u32(bstr - 4)).buffer));
    };
    assert.equal(spelled('VarBstrFromR8', words(5.6789e-11)), '0.000000000056789');
    assert.equal(spelled('VarBstrFromR8', words(5.6789e-12)), '5.6789E-12');
    assert.equal(spelled('VarBstrFromR8', words(999999999999999)), '999999999999999');
    assert.equal(spelled('VarBstrFromR8', words(1.234e16)), '1.234E+16');
    assert.equal(spelled('VarBstrFromR8', words(Math.PI)), '3.14159265358979');
    const float = (/** @type {number} */ number)=>[new Uint32Array(
        new Float32Array([number]).buffer)[0]];
    assert.equal(spelled('VarBstrFromR4', float(Math.PI)), '3.141593');
    assert.equal(spelled('VarBstrFromR4', float(1e8)), '1E+08');
    assert.equal(spelled('VarBstrFromI4', [-7]), '-7');
    host.bytes.fill(0, 0x3100, 0x3110);
    host.bytes[0x3102] = 2;
    host.putU32(0x3108, 150);
    assert.equal(spelled('VarBstrFromDec', [0x3100]), '1.5');
});

test('VariantChangeType moves same-width integers by their bits; a failure touches nothing', ()=>{
    setUp();
    const VT_I1 = 16;
    const VT_ERROR = 10;
    const VT_NULL = 1;
    host.putVariant(VARIANT_A, VT_I1, 0xff);
    host.putVariant(VARIANT_B, VT_I4, 77);
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_UI1]), S_OK);
    assert.deepEqual([host.u16(VARIANT_B), host.bytes[VARIANT_B + 8]], [VT_UI1, 255]);
    host.putVariant(VARIANT_B, VT_I4, 77);
    host.putVariant(VARIANT_A, VT_ERROR, 1);
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_I4]), DISP_E_TYPEMISMATCH);
    assert.equal(host.u32(VARIANT_B + 8), 77, 'a failure leaves the target');
    host.putVariant(VARIANT_A, VT_NULL, 0);
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_EMPTY]),
        DISP_E_TYPEMISMATCH);
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_NULL]), S_OK);
    host.putVariant(VARIANT_A, VT_BOOL, 1);
    host.putVariant(VARIANT_B, 0xff, 0);
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_BSTR]), 0x80020008,
        'DISP_E_BADVARTYPE: a target holding no variant type is not cleared');
    host.putVariant(VARIANT_B, VT_EMPTY, 0);
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_BSTR]), S_OK);
    assert.equal(host.u16(host.u32(VARIANT_B + 8)), '1'.charCodeAt(0), 'a boolean 1 is "1"');
    host.putVariant(VARIANT_A, VT_BYREF | 12, 0);
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_BYREF | VT_I4]),
        DISP_E_TYPEMISMATCH, 'a reference to nothing, before the reference asked for');
});

test('a conversion from an object reads its default value through Invoke', async()=>{
    setUp();
    const OBJECT = 0x4000;
    const VTABLE = 0x4010;
    host.putU32(OBJECT, VTABLE);
    host.putU32(VTABLE + 6 * 4, 0x5000);
    let fail = false;
    /** @type {number[][]} */
    const calls = [];
    Object.assign(host, {
        /** @param {number} entry @param {any[]} args */
        call: (entry, args)=>{
            calls.push([entry, ...args]);
            if (!fail)
            {
                host.putVariant(args[6], VT_UI1, 1);
            }
            return Promise.resolve(fail ? 0x8007000e : 0);
        },
    });
    fx = createAutomationFunctions(host);
    const OUT = 0x3000;
    host.bytes[OUT] = 10;
    assert.equal(await fx.VarUI1FromDisp.handler([OBJECT, 0x409, OUT]), S_OK);
    assert.equal(host.bytes[OUT], 1);
    const [entry, object, dispid, , , flags, params] = calls[0];
    assert.deepEqual([entry, object, dispid, flags, host.u32(params + 8)],
        [0x5000, OBJECT, 0, 2, 0]);
    fail = true;
    host.bytes[OUT] = 10;
    assert.equal(await fx.VarUI1FromDisp.handler([OBJECT, 0x409, OUT]), DISP_E_TYPEMISMATCH);
    assert.equal(host.bytes[OUT], 10);
});

test('SysReAllocStringLen shrinks in place and keeps the characters without a source', ()=>{
    setUp();
    host.putU32(SLOT, call('SysAllocStringLen', [0, 64]));
    const before = host.u32(SLOT);
    host.putWide(before, 'abcdef');
    assert.equal(call('SysReAllocStringLen', [SLOT, 0, 24]), 1);
    assert.equal(host.u32(SLOT), before);
    assert.equal(host.u32(before - 4), 48);
    assert.equal(host.u16(before + 48), 0);
    assert.equal(host.u16(before), 'a'.charCodeAt(0));
    assert.equal(call('SysReAllocStringLen', [SLOT, 0, 100]), 1);
    assert.equal(host.u16(host.u32(SLOT) + 2), 'b'.charCodeAt(0),
        'a grown string keeps its text');
    assert.equal(call('SysAllocStringByteLen', [TEXT, 0x80000000]), 0);
});

test('SysReAllocStringLen takes a source inside its own string, in place and grown', ()=>{
    setUp();
    host.putU32(SLOT, call('SysAllocStringLen', [0, 16]));
    const before = host.u32(SLOT);
    host.putWide(before, 'abcdefgh');
    // Shrinking in place from a source that overlaps where it lands.
    assert.equal(call('SysReAllocStringLen', [SLOT, before + 4, 3]), 1);
    assert.equal(host.u32(SLOT), before);
    assert.deepEqual([0, 1, 2, 3].map(i=>host.u16(before + i * 2)),
        [...'cde'].map(c=>c.charCodeAt(0)).concat(0));
    // Grown into a new block from the old one, read before it is freed.
    host.putWide(before, 'xyz');
    assert.equal(call('SysReAllocStringLen', [SLOT, before + 2, 40]), 1);
    const after = host.u32(SLOT);
    assert.equal(host.u32(after - 4), 80);
    assert.deepEqual([host.u16(after), host.u16(after + 2)], [...'yz'].map(c=>c.charCodeAt(0)));
});

test('VarBstrCat joins a string with itself', ()=>{
    setUp();
    const text = call('SysAllocStringLen', [0, 2]);
    host.putWide(text, 'ab');
    assert.equal(call('VarBstrCat', [text, text, SLOT]), 0);
    const joined = host.u32(SLOT);
    assert.equal(host.u32(joined - 4), 8);
    assert.deepEqual([0, 1, 2, 3, 4].map(i=>host.u16(joined + i * 2)),
        [...'abab'].map(c=>c.charCodeAt(0)).concat(0));
});

test('ClearCustData clears each item, frees the items and zeroes both fields', ()=>{
    setUp();
    const CUSTOM = 0x3000;
    const items = host.heap.allocate(64);
    host.bytes.fill(0, items, items + 64);
    host.putU32(CUSTOM, 2);
    host.putU32(CUSTOM + 4, items);
    host.putU32(SLOT, call('SysAllocString', [TEXT]));
    host.putVariant(items + 32 + 16, VT_BSTR, host.u32(SLOT));
    const live = host.live.size;
    call('ClearCustData', [CUSTOM]);
    assert.deepEqual([host.u32(CUSTOM), host.u32(CUSTOM + 4)], [0, 0]);
    assert.equal(host.live.size, live - 2, 'the string and the items');
});

test('VarBstrCmp takes only a missing or zero-length string as empty, a lone NUL as text', ()=>{
    setUp();
    const nul = call('SysAllocStringLen', [0, 1]);
    const empty = call('SysAllocStringLen', [0, 0]);
    assert.equal(call('VarBstrCmp', [nul, empty, 0x409, 0]), 2, 'VARCMP_GT');
    assert.equal(call('VarBstrCmp', [empty, 0, 0x409, 0]), 1, 'VARCMP_EQ');
    assert.equal(call('VarBstrCmp', [0, nul, 0, 0]), 0, 'VARCMP_LT');
});

test('VariantClear, VariantCopy and VariantCopyInd refuse a VARTYPE no variant holds', ()=>{
    setUp();
    const DISP_E_BADVARTYPE = 0x80020008;
    const VT_CLSID = 72;
    const VT_VECTOR = 0x1000;
    /** @type {[number, boolean][]} */
    const cases = [[15, false], [24, false], [VT_CLSID, true], [VT_BYREF | 1, false],
        [0x2000 | VT_I4, true], [VT_VECTOR | VT_I4, false], [36, true]];
    for (const [declared, clearable] of cases)
    {
        host.putVariant(VARIANT_A, declared, 0);
        assert.equal(call('VariantClear', [VARIANT_A]), clearable ? S_OK : DISP_E_BADVARTYPE,
            `VariantClear of ${declared}`);
    }
    host.putVariant(VARIANT_A, VT_CLSID, 0);
    host.putVariant(VARIANT_B, VT_EMPTY, 0);
    assert.equal(call('VariantCopy', [VARIANT_B, VARIANT_A]), DISP_E_BADVARTYPE,
        'a CLSID is cleared, never copied');
    host.putVariant(VARIANT_A, VT_UI1, 7);
    host.putVariant(VARIANT_B, 15, 0);
    assert.equal(call('VariantCopy', [VARIANT_B, VARIANT_A]), DISP_E_BADVARTYPE);
    assert.equal(host.u16(VARIANT_B), 15, 'a target that cannot be cleared stays');
    const VALUE = 0x3000;
    host.putU32(VALUE, 0x12345678);
    host.putU32(VALUE + 4, 0x9abcdef0);
    host.putVariant(VARIANT_A, VT_BYREF | 20, VALUE);
    host.putVariant(VARIANT_B, VT_EMPTY, 0);
    assert.equal(call('VariantCopyInd', [VARIANT_B, VARIANT_A]), S_OK);
    assert.deepEqual([host.u16(VARIANT_B), host.u32(VARIANT_B + 8), host.u32(VARIANT_B + 12)],
        [20, 0x12345678, 0x9abcdef0], 'an I8 by its bytes');
    host.putVariant(VARIANT_A, VT_BYREF | VT_VECTOR | VT_I4, VALUE);
    assert.equal(call('VariantCopyInd', [VARIANT_B, VARIANT_A]), E_INVALIDARG);
    host.putVariant(VARIANT_A, VT_BYREF | 25, VALUE);
    assert.equal(call('VariantCopyInd', [VARIANT_B, VARIANT_A]), E_INVALIDARG);
    host.putVariant(VARIANT_A, VT_BYREF | VT_BSTR, VALUE);
    host.putU32(VALUE, call('SysAllocString', [TEXT]));
    assert.equal(call('VariantCopyInd', [VARIANT_A, VARIANT_A]), S_OK);
    assert.equal(host.u16(VARIANT_A), VT_BSTR);
    assert.notEqual(host.u32(VARIANT_A + 8), host.u32(VALUE), 'a string is copied, not shared');
});

test('a SAFEARRAY keeps its VARTYPE or IID in front of its descriptor, as Windows does', ()=>{
    setUp();
    const OUT = 0x3000;
    const BOUND = 0x3100;
    assert.equal(call('SafeArrayAllocDescriptor', [0, OUT]), E_INVALIDARG);
    assert.equal(call('SafeArrayAllocDescriptor', [0x10000, OUT]), E_INVALIDARG);
    assert.equal(call('SafeArrayAllocDescriptor', [1, 0]), 0x80004003, 'E_POINTER');
    assert.equal(call('SafeArrayAllocDescriptorEx', [VT_BSTR, 1, OUT]), S_OK);
    const strings = host.u32(OUT);
    assert.deepEqual([host.u16(strings + 2), host.u32(strings - 4)], [0x80, VT_BSTR],
        'FADF_HAVEVARTYPE and the type at -4; FADF_BSTR is SafeArrayCreate\'s');
    assert.equal(call('SafeArrayGetVartype', [strings, OUT]), S_OK);
    assert.equal(host.u16(OUT), VT_BSTR);
    assert.equal(call('SafeArrayGetIID', [strings, OUT]), E_INVALIDARG);
    assert.equal(call('SafeArrayDestroyDescriptor', [strings]), S_OK);

    host.putU32(BOUND, 3);
    host.putU32(BOUND + 4, 0);
    const objects = call('SafeArrayCreate', [9, 1, BOUND]);
    assert.equal(host.u16(objects + 2), 0x440, 'FADF_DISPATCH | FADF_HAVEIID');
    assert.equal(host.u32(objects - 16), 0x00020400, 'IID_IDispatch at -16');
    assert.equal(call('SafeArrayGetVartype', [objects, OUT]), S_OK);
    assert.equal(host.u16(OUT), 9);

    const vector = call('SafeArrayCreateVector', [VT_I4, 0, 10]);
    assert.equal(host.u16(vector + 2), 0x2080, 'FADF_CREATEVECTOR | FADF_HAVEVARTYPE');
    assert.equal(host.u32(vector + 12), vector + 24, 'its data in the same block');
    assert.equal(call('SafeArrayDestroyData', [vector]), S_OK);
    assert.deepEqual([host.u16(vector + 2), host.u32(vector + 12)], [0x80, 0]);
    assert.equal(call('SafeArrayDestroy', [vector]), S_OK);

    for (let lock = 0; lock < 0xffff; lock++)
    {
        call('SafeArrayLock', [objects]);
    }
    assert.equal(call('SafeArrayLock', [objects]), 0x8000ffff, 'E_UNEXPECTED past 65535');
    host.putU32(objects + 8, 0);
    host.putU16(objects + 2, host.u16(objects + 2) | 0x10);
    assert.equal(call('SafeArrayRedim', [objects, BOUND]), 0x8002000d,
        'a fixed-size array is refused as a locked one');
});

test('a 64-bit process\'s SAFEARRAY has its data at 16, its bounds at 24, and a quadword for'
    + ' each string or interface', async()=>{
    host = fakeHost();
    /** @type {[number, number[]][]} */
    const called = [];
    fx = createAutomationFunctions({ ...host, guest: guestOver(host.bytes, 8),
        /** @param {number} entry @param {any[]} args */
        call: (entry, args)=>{
            called.push([entry, args]);
            return Promise.resolve(0);
        } });
    const INDEX = 0x3040;
    const BOUND = 0x3100;
    const HIGH = 0xdddddddd;
    /** A pointer-sized cell whose upper half is not zero. @param {number} at */
    const dirty = at=>{
        host.putU32(at, HIGH);
        host.putU32(at + 4, HIGH);
    };

    const vector = call('SafeArrayCreateVector', [VT_BSTR, 0, 3]);
    assert.equal(host.u32(vector + 4), 8, 'cbElements: a string is a pointer');
    const data = vector + 32;
    assert.deepEqual([host.u32(vector + 16), host.u32(vector + 20)], [data, 0],
        'pvData at 16, the vector\'s data after its one bound');
    assert.deepEqual([host.u32(vector + 24), host.u32(vector + 28)], [3, 0], 'the bound at 24');
    host.putWide(TEXT, 'second');
    const made = call('SysAllocString', [TEXT]);
    host.putU32(INDEX, 1);
    assert.equal(call('SafeArrayPutElement', [vector, INDEX, made]), S_OK);
    call('SysFreeString', [made]);
    assert.deepEqual([host.u32(data), host.u32(data + 4)], [0, 0], 'element 0 untouched');
    const stored = host.u32(data + 8);
    assert.ok(stored !== 0 && host.u32(data + 12) === 0, 'element 1 is 8 bytes on, whole');
    dirty(SLOT);
    assert.equal(call('SafeArrayGetElement', [vector, INDEX, SLOT]), S_OK);
    const copy = host.u32(SLOT);
    assert.equal(host.u32(SLOT + 4), 0, 'the copy is written whole');
    assert.equal(call('SysStringLen', [copy]), 6);
    call('SysFreeString', [copy]);
    dirty(SLOT);
    assert.equal(call('SafeArrayAccessData', [vector, SLOT]), S_OK);
    assert.deepEqual([host.u32(SLOT), host.u32(SLOT + 4)], [data, 0], 'pvData out whole');
    assert.equal(host.u32(vector + 8), 1, 'cLocks still at 8');
    assert.equal(call('SafeArrayUnaccessData', [vector]), S_OK);
    assert.equal(call('SafeArrayGetUBound', [vector, 1, SLOT]), S_OK);
    assert.equal(host.u32(SLOT), 2);
    dirty(SLOT);
    assert.equal(call('SafeArrayCopy', [vector, SLOT]), S_OK);
    const duplicate = host.u32(SLOT);
    assert.equal(host.u32(SLOT + 4), 0, 'the copy\'s descriptor written whole');
    const duplicated = host.u32(duplicate + 16);
    assert.ok(host.u32(duplicated + 8) !== 0 && host.u32(duplicated + 8) !== stored,
        'the string at 8 copied, not shared');
    assert.equal(call('SafeArrayDestroy', [duplicate]), S_OK);
    assert.equal(call('SafeArrayDestroy', [vector]), S_OK);

    host.putU32(BOUND, 2);
    host.putU32(BOUND + 4, 0);
    for (const [type, size] of [[VT_I4, 4], [VT_UNKNOWN, 8], [12, 24], [37, 8]])
    {
        const array = call('SafeArrayCreate', [type, 1, BOUND]);
        assert.equal(call('SafeArrayGetElemsize', [array]), size, `VARTYPE ${type}`);
        assert.equal(host.u32(array + 24), 2, `VARTYPE ${type}: the bound at 24`);
        assert.equal(call('SafeArrayDestroy', [array]), S_OK);
    }

    // An interface element is a quadword, and the reference it takes and gives
    // back goes through AddRef and Release, a quadword apart in the vtable.
    const vtable = OBJECT_A + 0x100;
    host.putU32(OBJECT_A, vtable);
    host.putU32(vtable + 8, 0xa1);
    host.putU32(vtable + 16, 0xb2);
    const objects = call('SafeArrayCreate', [VT_UNKNOWN, 1, BOUND]);
    host.putU32(INDEX, 1);
    assert.equal(await settled('SafeArrayPutElement', [objects, INDEX, OBJECT_A]), S_OK);
    const cells = host.u32(objects + 16);
    assert.deepEqual([host.u32(cells + 8), host.u32(cells + 12)], [OBJECT_A, 0]);
    assert.equal(await settled('SafeArrayDestroy', [objects]), S_OK);
    assert.deepEqual(called, [[0xa1, [OBJECT_A]], [0xb2, [OBJECT_A]]], 'AddRef, then Release');

    // A record array's IRecordInfo is the pointer before the descriptor.
    called.length = 0;
    dirty(SLOT);
    assert.equal(call('SafeArrayAllocDescriptorEx', [36, 1, SLOT]), S_OK);
    const records = host.u32(SLOT);
    assert.equal(host.u32(SLOT + 4), 0, 'the descriptor written whole');
    assert.equal(await settled('SafeArraySetRecordInfo', [records, OBJECT_A]), S_OK);
    assert.deepEqual([host.u32(records - 8), host.u32(records - 4)], [OBJECT_A, 0]);
    dirty(SLOT);
    assert.equal(await settled('SafeArrayGetRecordInfo', [records, SLOT]), S_OK);
    assert.deepEqual([host.u32(SLOT), host.u32(SLOT + 4)], [OBJECT_A, 0]);
    assert.deepEqual(called, [[0xa1, [OBJECT_A]], [0xa1, [OBJECT_A]]]);
});

test('VariantChangeType turns an array of bytes into a string of them and back', ()=>{
    setUp();
    const bytes = call('SafeArrayCreateVector', [VT_UI1, 0, 4]);
    host.bytes.set([0x48, 0x65, 0x6c, 0x6c], host.u32(bytes + 12));
    host.putVariant(VARIANT_A, 0x2000 | VT_UI1, bytes);
    host.putVariant(VARIANT_B, VT_EMPTY, 0);
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, VT_BSTR]), S_OK);
    assert.equal(host.u16(host.u32(VARIANT_B + 8)), 0x6548, '"He" in one character');
    assert.equal(call('VariantChangeType', [VARIANT_A, VARIANT_B, 0, 0x2000 | VT_UI1]), S_OK);
    assert.equal(host.u16(VARIANT_A), 0x2000 | VT_UI1);
    assert.equal(call('VariantChangeType', [VARIANT_B, VARIANT_A, 0, 0x2000 | 16]),
        DISP_E_TYPEMISMATCH, 'not into an array of another type');
});

test('DispGetParam names a failing argument by its place in rgvarg, not its position', ()=>{
    setUp();
    const PARAMS = 0x3000;
    const ARGS = 0x3100;
    for (let index = 0; index < 3; index++)
    {
        host.putVariant(ARGS + index * 16, VT_I2, index);
    }
    host.putU32(PARAMS, ARGS);
    host.putU32(PARAMS + 4, 0);
    host.putU32(PARAMS + 8, 3);
    host.putU32(PARAMS + 12, 0);
    host.putU32(SLOT, 0xdeadbeef);
    assert.equal(call('DispGetParam', [PARAMS, 2, VT_I2, 0, SLOT]), E_INVALIDARG);
    assert.equal(host.u32(SLOT), 0, 'position 2 is rgvarg[0]');
    host.putU32(SLOT, 0xdeadbeef);
    assert.equal(call('DispGetParam', [PARAMS, 3, VT_I2, 0, SLOT]), 0x80020004,
        'DISP_E_PARAMNOTFOUND before the missing result is looked at');
    assert.equal(host.u32(SLOT), 0xdeadbeef);
});

test('CreateStdDispatch wants an object, its type information and an out pointer', ()=>{
    setUp();
    assert.equal(call('CreateStdDispatch', [0, 0, 0, 0]), E_INVALIDARG);
    host.putU32(SLOT, 0xdeadbeef);
    assert.equal(call('CreateStdDispatch', [0, 0x4000, 0, SLOT]), E_INVALIDARG);
    assert.equal(host.u32(SLOT), 0);
});

test('VarCmp: text beside a number is greater unless VT_RESERVED sits on one side', ()=>{
    setUp();
    const VT_RESERVED = 0x8000;
    host.putWide(TEXT, '7');
    const seven = call('SysAllocString', [TEXT]);
    /** @param {number} leftType @param {number} rightType */
    const compare = (leftType, rightType)=>{
        host.putVariant(VARIANT_A, leftType, seven);
        host.putVariant(VARIANT_B, rightType, 42);
        return call('VarCmp', [VARIANT_A, VARIANT_B, 0x409, 0]);
    };
    assert.equal(compare(VT_BSTR, VT_I4), 2, 'text is greater');
    assert.equal(compare(VT_BSTR | VT_RESERVED, VT_I4), 2, '"7" against "42" as text');
    assert.equal(compare(VT_BSTR, VT_I4 | VT_RESERVED), 0, '7 against 42 as numbers');
    host.putVariant(VARIANT_A, VT_R8, 0);
    host.bytes.set(new Uint8Array(new Float32Array([1]).buffer), VARIANT_A + 8);
    host.putU16(VARIANT_A, 4);
    host.putVariant(VARIANT_B, VT_R8, 0);
    new DataView(host.bytes.buffer).setFloat64(VARIANT_B + 8, 1 + 1e-8, true);
    assert.equal(call('VarCmp', [VARIANT_A, VARIANT_B, 0x409, 0]), 1,
        'a double is a float beside a float');
    host.putVariant(VARIANT_A, 16, 1);
    assert.equal(call('VarCmp', [VARIANT_A, VARIANT_B, 0x409, 0]), DISP_E_TYPEMISMATCH,
        'VT_I1 is not compared');
});

test('VarCat joins an object\'s default value and answers Invoke\'s failure', async()=>{
    setUp();
    const OBJECT = 0x4000;
    host.putU32(OBJECT, 0x4010);
    host.putU32(0x4010 + 6 * 4, 0x5000);
    let fail = 0;
    Object.assign(host, {
        /** @param {number} entry @param {any[]} args */
        call: (entry, args)=>{
            if (entry === 0x5000 && fail === 0)
            {
                host.putVariant(args[6], VT_UI1, 34);
            }
            return Promise.resolve(entry === 0x5000 ? fail : 0);
        },
    });
    fx = createAutomationFunctions(host);
    host.putWide(TEXT, '12');
    host.putVariant(VARIANT_A, VT_BSTR, call('SysAllocString', [TEXT]));
    host.putVariant(VARIANT_B, 9, OBJECT);
    const OUT = 0x2040;
    assert.equal(await fx.VarCat.handler([VARIANT_A, VARIANT_B, OUT]), S_OK);
    const bstr = host.u32(OUT + 8);
    assert.equal(String.fromCharCode(...new Uint16Array(host.bytes.slice(bstr, bstr + 8).buffer)),
        '1234');
    fail = 0x8007000e;
    assert.equal((await fx.VarCat.handler([VARIANT_A, VARIANT_B, OUT])) >>> 0, 0x8007000e);
});

test('VarNumFromParseNum: hex digits are bits for the first type wide enough', ()=>{
    setUp();
    const NUMPARSE = 0x3000;
    const DIGITS = 0x3100;
    /** @param {number[]} digits @param {number} shift @param {number} bits */
    const make = (digits, shift, bits)=>{
        host.putU32(NUMPARSE, digits.length);
        host.putU32(NUMPARSE + 8, 0);
        host.putU32(NUMPARSE + 16, shift);
        host.putU32(NUMPARSE + 20, 0);
        host.bytes.set(digits, DIGITS);
        return call('VarNumFromParseNum', [NUMPARSE, DIGITS, bits, VARIANT_A]);
    };
    assert.equal(make([8, 2], 4, 0x3f0004), S_OK);
    assert.deepEqual([host.u16(VARIANT_A), host.bytes[VARIANT_A + 8]], [16, 0x82], 'VT_I1 -126');
    assert.equal(make([7, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15], 4,
        1 << 20), S_OK);
    assert.equal(host.u16(VARIANT_A), 20, 'VT_I8 read exactly');
    assert.equal(host.u32(VARIANT_A + 12), 0x7fffffff);
    assert.equal(make([5], 0, 1 << 14), S_OK);
    assert.equal(host.u16(VARIANT_A), 14, 'a DECIMAL when that is all that is asked for');
});

test('OleTranslateColor makes an OLE_COLOR a COLORREF by its high byte', ()=>{
    // MFC dialogs and ActiveX hosts translate their system colours through it
    // (3DMark06 imports it by ordinal 421).
    host = fakeHost();
    fx = createAutomationFunctions(/** @type {any} */ ({ ...host,
        user32: (/** @type {string} */ name)=>(name === 'GetSysColor'
            ? { handler: (/** @type {number[]} */ [index])=>0x00c0c0c0 + index } : undefined),
        gdi32: (/** @type {string} */ name)=>(name === 'GetPaletteEntries'
            ? { handler: (/** @type {number[]} */ [, index])=>(index < 16 ? 1 : 0) } : undefined),
    }));
    assert.equal(OLEAUT32_ORDINALS[421], 'OleTranslateColor');
    const translate = (/** @type {number} */ color, palette = 0)=>{
        const answer = call('OleTranslateColor', [color, palette, SLOT]);
        return [answer, host.u32(SLOT)];
    };
    assert.deepEqual(translate(0x00123456), [0, 0x00123456], 'an RGB value as it is');
    assert.deepEqual(translate(0x00123456, 0x77), [0, 0x02123456], 'palette-relative with one');
    assert.deepEqual(translate(0x80000005), [0, 0x00c0c0c5], 'COLOR_WINDOW through GetSysColor');
    assert.equal(call('OleTranslateColor', [0x8000001f, 0, SLOT]), 0x80070057,
        'past COLOR_MENUBAR');
    assert.deepEqual(translate(0x01000003, 0x77), [0, 0x01000003], 'an index the palette has');
    assert.equal(call('OleTranslateColor', [0x01000020, 0x77, SLOT]), 0x80070057);
    assert.equal(call('OleTranslateColor', [0x03000000, 0, SLOT]), 0x80070057);
    assert.equal(call('OleTranslateColor', [0x80000005, 0, 0]), 0, 'no pointer: S_OK all the same');
});

test('OleLoadPicturePath reads a name as a URL moniker does, and OleLoadPictureFile as a path',
    async()=>{
        const lib = libraryHost('c:\\pictures\\here.bmp', new Uint8Array(8));
        const before = lib.live.size;
        lib.files.read = ()=>{ throw new Error('unexpected whole-file snapshot'); };
        lib.files.readInto = async(node, offset, length, put)=>{
            put(new Uint8Array(4), 0);
            put(new Uint8Array(4), 4);
            return 8;
        };
        const fns = createAutomationFunctions(lib);
        const IID = 0x3000;
        lib.putU32(SLOT, 0xdeadbeef);
        assert.equal(await fns.OleLoadPicturePath.handler([0, 0, 0, 0, IID, SLOT]) | 0,
            0x80070057 | 0, 'no name: E_INVALIDARG');
        assert.equal(lib.u32(SLOT), 0xdeadbeef, 'the out pointer left as it was');
        lib.putWide(TEXT, 'here.bmp');
        assert.equal(await fns.OleLoadPicturePath.handler([TEXT, 0, 0, 0, 0, SLOT]) | 0,
            0x800c000d | 0, 'a name that is no path and no URL: INET_E_UNKNOWN_PROTOCOL');
        assert.equal(lib.u32(SLOT), 0);
        lib.putWide(TEXT, 'C:\\pictures\\gone.bmp');
        assert.equal(await fns.OleLoadPicturePath.handler([TEXT, 0, 0, 0, IID, SLOT]) | 0,
            0x800c0005 | 0, 'a path to nothing: INET_E_RESOURCE_NOT_FOUND');
        lib.putWide(TEXT, 'file:///C:/pictures/gone.bmp');
        assert.equal(await fns.OleLoadPicturePath.handler([TEXT, 0, 0, 0, IID, SLOT]) | 0,
            0x800c0005 | 0, 'a file: URL to nothing, the same');
        lib.putWide(TEXT, 'file:///C:/pictures/here.bmp');
        assert.equal(await fns.OleLoadPicturePath.handler([TEXT, 0, 0, 0, IID, SLOT]) | 0,
            0x800a01e1 | 0, 'the file read: eight bytes of no picture');

        assert.equal(await fns.OleLoadPictureFile.handler([3, 0, TEXT, 0, SLOT]) | 0,
            0x800a0035 | 0, 'a name that is no BSTR: CTL_E_FILENOTFOUND');
        assert.equal(await fns.OleLoadPictureFile.handler([VT_BSTR, 0, TEXT, 0, SLOT]) | 0,
            0x800a004b | 0, 'a URL is no path: CTL_E_PATHFILEACCESSERROR');
        lib.putWide(TEXT, 'C:\\pictures\\gone.bmp');
        assert.equal(await fns.OleLoadPictureFile.handler([VT_BSTR, 0, TEXT, 0, SLOT]) | 0,
            0x800a0035 | 0, 'a path to nothing: CTL_E_FILENOTFOUND');
        assert.equal(lib.live.size, before);
        assert.equal(argBytesOf(fns.OleLoadPicturePath), 24);
        assert.equal(argBytesOf(fns.OleLoadPictureFile), 20);
    });

test('LoadTypeLib follows distant PE headers and consumes borrowed section windows', async()=>{
    const rsrc = buildResources([{ type: 'TYPELIB',
        names: [{ name: 1, langs: [{ lang: 0, data: [...FIXTURE_LIBRARY] }] }] }]);
    const { bytes } = buildImage(rsrc);
    const distant = 0x10000003;
    const source = new DataView(bytes.buffer);
    const start = source.getUint32(0x178 + 20, true);
    const dos = new Uint8Array(1024);
    dos.set(bytes.subarray(0, 64));
    new DataView(dos.buffer).setUint32(0x3c, distant, true);
    const count = 111;
    const table = new Uint8Array(248 + 40 * count);
    table.set(bytes.subarray(0x80, 0x178));
    table.set(bytes.subarray(0x178, 0x178 + 40), table.length - 40);
    new DataView(table.buffer).setUint16(6, count, true);
    const lib = libraryHost('c:\\lib\\distant.exe', bytes);
    const stat = lib.files.stat;
    lib.files.stat = path=>({ ...stat(path), size: 512 << 20 });
    const window = new Uint8Array(Math.max(4096, FIXTURE_LIBRARY.length));
    let closed = 0;
    lib.files.close = ()=>{ closed++; };
    lib.files.read = (node, offset, length)=>{
        window.fill(0xcc);
        if (!offset)
        {
            assert.ok(length <= dos.length);
            window.set(dos.subarray(0, length));
        }
        else if (offset >= distant)
        {
            assert.ok(length <= 4096);
            const pos = offset - distant;
            window.set(table.subarray(pos, pos + length));
        }
        else
        {
            assert.ok(offset >= start);
            window.set(bytes.subarray(offset, offset + length));
        }
        const data = window.subarray(0, length);
        return lib.opened.length % 2 ? data : Promise.resolve(data);
    };
    const fns = createAutomationFunctions(lib);
    lib.putWide(TEXT, 'C:\\lib\\distant.exe');
    for (let pass = 1; pass <= 2; pass++)
    {
        const hr = fns.LoadTypeLib.handler([TEXT, SLOT]);
        assert.equal(hr instanceof Promise, pass === 2);
        assert.equal(await hr, 0);
        assert.equal(lib.published[pass - 1].id, IID_ITYPELIB);
        assert.equal(closed, pass);
    }
});

test('picture reads report I/O failure separately from a missing file and release the block',
    async()=>{
        const lib = libraryHost('c:\\pictures\\here.bmp', new Uint8Array(8));
        const before = lib.live.size;
        lib.files.readInto = async()=>{ throw new Error('test read rejected'); };
        const fns = createAutomationFunctions(lib);
        lib.putWide(TEXT, 'C:\\pictures\\here.bmp');
        assert.equal(await fns.OleLoadPicturePath.handler([TEXT, 0, 0, 0, 0x3000, SLOT]) | 0,
            0x8003001e | 0);
        assert.equal(await fns.OleLoadPictureFile.handler([VT_BSTR, 0, TEXT, 0, SLOT]) | 0,
            0x800a004b | 0);
        assert.ok(lib.said.some(text=>text.includes('OleLoadPicturePath: test read rejected')));
        assert.ok(lib.said.some(text=>text.includes('OleLoadPictureFile: test read rejected')));
        assert.equal(lib.live.size, before);
        assert.equal(lib.u32(SLOT), 0);
    });

test('VarNeg and VariantChangeType between R4 and R8: each keeps a NaN\'s bits', ()=>{
    // Left as a JavaScript number, a NaN has neither sign nor payload in Safari's engine.
    setUp();
    const [IN, OUT] = [0x1000, 0x1040];
    /**
     * @param {string} name @param {number} from @param {number} high @param {number} low
     * @param {number[]} rest
     */
    const answered = (name, from, high, low, ...rest)=>{
        host.putU32(IN, from);
        host.putU32(IN + 8, low);
        host.putU32(IN + 12, high);
        assert.equal(call(name, name === 'VarNeg' ? [IN, OUT] : [OUT, IN, ...rest]), S_OK);
        return [host.u32(OUT + 12), host.u32(OUT + 8)];
    };
    const [R4, R8, DATE] = [4, 5, 7];
    for (const type of [R8, DATE])
    {
        assert.deepEqual(answered('VarNeg', type, 0xfff80001, 0x23456780),
            [0x7ff80001, 0x23456780]);
        assert.deepEqual(answered('VarNeg', type, 0x7ff80000, 1), [0xfff80000, 1]);
    }
    assert.equal(answered('VarNeg', R4, 0, 0xffc12345)[1], 0x7fc12345);
    assert.deepEqual(answered('VariantChangeType', R4, 0, 0xffc12345, 0, R8),
        [0xfff82468, 0xa0000000]);
    assert.equal(answered('VariantChangeType', R8, 0xfff82468, 0xa0000000, 0, R4)[1], 0xffc12345);
});
