/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Builds the emitter: the Rust of `src/emit-rust/` compiled by rustc for wasm32 into
 * `src/emit-rust.wasm` and for wasm64, a memory64's, into `src/emit-rust64.wasm`; the interpreter
 * (`run.rs`) into `src/interp-run*.bytes.js`, as text, for a module made at once, the operations'
 * names into `src/operations.built.js`; and beside them in `src/emit-rust.built.js` the SHA-256 of each and of the sources they came from. The opcode
 * map and what a runtime's routines do are not written twice: `tables.rs` is made here from
 * `decode/table.js` and `helpers.js`. `emit-rust.itest.js` fails when a source or a table changed
 * and this was not run again.
 *
 *   node modules/cork/scripts/build-emit-rust.mjs [--tables | --changed]
 *
 * `--tables` writes `tables.rs` and `places.rs` alone; `--changed` builds nothing where the bytes
 * are of these sources already, so that a merge which leaves them asks for no compiler
 * (`after-merge.mjs`).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../../tools/lib/common.mjs';
import { CPUID_LEAVES } from '../src/cpuid.js';
import * as table from '../src/decode/table.js';
import { LOCKABLE, LONG_OPS, LONG_SIMD_LEFT, LONG_SIMD_QUAD, STRING_OPS, X87_LEFT }
    from '../src/emit/long-ops.js';
import { CMPXCHG16B, LONG_BRANCHES, LONG_INVALID, LONG_STACK, MOVSXD, XCHG_R8 }
    from '../src/decode/decoder.js';
import { CRT_EFFECTS, RUNTIME_HELPERS, routineKinds } from '../src/helpers.js';
import { LIBM } from '../src/emit/math-imports.js';
import { withSharedMemoryImport } from '../src/wasm/shared-import.js';
import { SIMD } from '../src/wasm/simd.js';
import { BLOCK_SHIFT, BlockSlot, CALL_HASH, CALL_STRIDE, EntrySlot, HASH_BLOCK, HASH_FACTOR,
    HASH_NEAR, HASH_WITHIN, Mechanism, NULL_RANGE, STACK_SLACK, Tables, TransferSlot, USED_SHIFT,
    WIDEST, ownLayout } from '../src/runtime/layout.js';
import { CallProfile, CallStack, recordOffsets } from '../src/runtime/state-places.js';
import { NanRecord } from '../src/runtime/nan-record.js';
import { PageFlag } from '../src/runtime/pages.js';
import { BY_TABLE } from '../src/emit/page-helpers.js';
import { TIER_ENTRY, TIER_SLOT } from '../src/emit/module.js';
import { ANY_TOP } from '../src/runtime/entries.js';
import { FRAME_CHECK, FRAME_CLOSED, FRAME_ENTRY_BITS, FRAME_OUT, FRAME_SEAM, FRAME_TRIMMED }
    from '@bottlify/cellar';

const SOURCES = new URL('../src/emit-rust/', import.meta.url);
/** For a memory of 32-bit addresses, and of 64-bit ones. */
const FILES = ['emit-rust.wasm', 'emit-rust64.wasm'].map(name=>
    new URL(`../src/${name}`, import.meta.url));
const BUILT = new URL('../src/emit-rust.built.js', import.meta.url);
/** The operations' names, for who is told an instruction by its numbers. */
const NAMES = new URL('../src/operations.built.js', import.meta.url);
const LICENSE = ['/*', ' * Copyright © 2026 Bottlify Project',
    ' * Licensed under the Mozilla Public License, version 2.0',
    ' * See LICENSE for details', ' */', ''];

/** The compiler the committed bytes come from: another one's are other bytes for the same code. */
const RUSTC = '1.100.1';

/** The operations the Rust emits, by the file that lowers them, any other answered as not its
 * own. A layer adds its own list; `tables.rs` gives each layer the range its numbers lie in. */
const LAYERS = {
    integer: ['add', 'or', 'adc', 'sbb', 'and', 'sub', 'xor', 'cmp', 'test', 'mov', 'movzx',
        'movsx', 'movsxd', 'lea', 'inc', 'dec', 'not', 'neg', 'shl', 'sal', 'shr', 'sar', 'imul',
        'push',
        'pop', 'nop', 'call', 'ret', 'jmp', 'hlt', 'jcc', 'out'],
    rest: ['setcc', 'cmovcc', 'cdq', 'cwde', 'leave', 'mul', 'div', 'idiv', 'rol', 'ror', 'shld',
        'shrd', 'bsf', 'bsr', 'bt', 'bts', 'btr', 'btc', 'bswap', 'xchg', 'cmpxchg', 'xadd', 'cld',
        'std', 'rdtsc', 'cmpxchg8b',
        'cmpxchg16b', 'pushf', 'popf', 'pushad', 'popad', 'lahf', 'sahf', 'clc',
        'stc', 'cmc'],
    calls: ['crt'],
    strings: ['movs', 'cmps', 'stos', 'lods', 'scas'],
    x87: ['fld', 'fild', 'fld1', 'fldz', 'fldpi', 'fldl2e', 'fldln2', 'fldlg2', 'fldl2t', 'fst',
        'fstp', 'fist', 'fistp', 'fisttp', 'fbstp', 'fbld', 'fxch', 'ffree', 'ffreep', 'fincstp',
        'fdecstp', 'fchs', 'fabs', 'fsqrt', 'frndint', 'fscale', 'fxtract', 'fsin', 'fcos',
        'fsincos', 'fptan', 'fpatan', 'f2xm1', 'fyl2x', 'fyl2xp1', 'fprem', 'fprem1', 'fadd',
        'fsub', 'fsubr', 'fmul', 'fdiv', 'fdivr', 'faddp', 'fsubp', 'fsubrp', 'fmulp', 'fdivp',
        'fdivrp', 'fiadd', 'fisub', 'fisubr', 'fimul', 'fidiv', 'fidivr', 'fcom', 'fcomp',
        'fcompp', 'fucom', 'fucomp', 'fucompp', 'ftst', 'ficom', 'ficomp', 'fcomi', 'fcomip',
        'fucomi', 'fucomip', 'fcmovb', 'fcmove', 'fcmovbe', 'fcmovu', 'fcmovnb', 'fcmovne',
        'fcmovnbe', 'fcmovnu', 'fxam', 'fwait', 'fnop', 'fnclex', 'fninit', 'fldcw', 'fnstsw',
        'fnstcw', 'fnstenv', 'fnsave', 'fldenv', 'frstor'],
    // Its ranges are matched by place: the float forms are ps, pd, ss and sd in each family.
    simd: [...['add', 'sub', 'mul', 'div', 'sqrt', 'min', 'max', 'cmp', 'round'].flatMap(name=>
        ['ps', 'pd', 'ss', 'sd'].map(form=>name + form)),
    'movaps', 'movups', 'movapd', 'movupd', 'movdqa', 'movdqu', 'lddqu', 'movntps', 'movntpd',
    'movntdq', 'movntdqa', 'movss', 'movsd', 'movlps', 'movlpd', 'movhps', 'movhpd', 'movd', 'movq',
    'movddup', 'movsldup', 'movshdup', 'haddps', 'haddpd', 'hsubps', 'hsubpd', 'addsubps',
    'addsubpd', 'stmxcsr', 'ldmxcsr', 'rsqrtps', 'rsqrtss', 'rcpps', 'rcpss', 'comiss', 'ucomiss',
    'comisd', 'ucomisd', 'movmskps', 'movmskpd', 'cvtsi2ss', 'cvtsi2sd', 'cvttss2si', 'cvtss2si',
    'cvttsd2si', 'cvtsd2si', 'cvtss2sd', 'cvtsd2ss', 'cvtdq2ps', 'cvtps2pd', 'cvtpd2ps',
    'cvtdq2pd', 'cvttps2dq', 'cvtps2dq', 'cvttpd2dq', 'cvtpd2dq', 'andps', 'andpd', 'pand',
    'orps', 'orpd', 'por', 'xorps', 'xorpd', 'pxor', 'andnps', 'andnpd', 'pandn', 'shufps',
    'shufpd', 'unpcklps', 'unpcklpd', 'unpckhps', 'unpckhpd', 'paddb', 'paddw', 'paddd', 'paddq',
    'paddsb', 'paddsw', 'paddusb', 'paddusw', 'psubb', 'psubw', 'psubd', 'psubq', 'psubsb',
    'psubsw', 'psubusb', 'psubusw', 'pcmpeqb', 'pcmpeqw', 'pcmpeqd', 'pcmpgtb', 'pcmpgtw',
    'pcmpgtd', 'pmullw', 'pminub', 'pmaxub', 'pminsw', 'pmaxsw', 'pavgb', 'pavgw', 'pmaddwd',
    'packsswb', 'packuswb', 'packssdw', 'pmulhw', 'pmulhuw', 'pmuludq', 'psadbw', 'punpcklbw',
    'punpcklwd', 'punpckldq', 'punpcklqdq', 'punpckhbw', 'punpckhwd', 'punpckhdq', 'punpckhqdq',
    'psllw', 'pslld', 'psllq', 'psrlw', 'psrld', 'psrlq', 'psraw', 'psrad', 'pslldq', 'psrldq',
    'pmovmskb', 'pextrw', 'pinsrw', 'pshufd', 'pshuflw', 'pshufhw', 'maskmovdqu', 'pshufb',
    'phaddw', 'phaddd', 'phaddsw', 'phsubw', 'phsubd', 'phsubsw', 'pmaddubsw', 'psignb', 'psignw',
    'psignd', 'pmulhrsw', 'pabsb', 'pabsw', 'pabsd', 'palignr', 'pblendvb', 'blendvps',
    'blendvpd', 'blendps', 'blendpd', 'pblendw', 'ptest',
    ...['pmovsx', 'pmovzx'].flatMap(name=>['bw', 'bd', 'bq', 'wd', 'wq', 'dq']
        .map(form=>name + form)),
    'pmuldq', 'pcmpeqq', 'pcmpgtq', 'packusdw', 'pminsb', 'pminsd', 'pminuw', 'pminud', 'pmaxsb',
    'pmaxsd', 'pmaxuw', 'pmaxud', 'pmulld', 'phminposuw', 'dpps', 'dppd', 'mpsadbw', 'pextrb',
    'pextrd', 'extractps', 'pinsrb', 'pinsrd', 'insertps',
    'pcmpestri', 'pcmpestrm', 'pcmpistri', 'pcmpistrm'],
    // Those of MMX's that no XMM register has too: `one.mmx` tells the rest.
    mmx: ['emms', 'movntq', 'maskmovq', 'pshufw', 'cvtps2pi', 'cvttps2pi', 'cvtpd2pi', 'cvttpd2pi',
        'cvtpi2ps', 'cvtpi2pd', 'movq2dq', 'movdq2q'],
    // Those that are nothing, a way out or a word of the processor's among them.
    rare: ['loop', 'loope', 'loopne', 'jecxz', 'xlat', 'cpuid', 'sgdt', 'sidt', 'sldt', 'str',
        'smsw', 'rcl', 'rcr', 'popcnt', 'crc32', 'movnti', 'movbe', 'arpl', 'salc', 'daa', 'das',
        'aaa', 'aas', 'aam', 'aad', 'enter', 'int', 'int3', 'into', 'ud1', 'ud2', 'bound',
        'prefetch', 'prefetchw', 'prefetchnta', 'prefetcht0', 'prefetcht1', 'prefetcht2', 'lfence',
        'mfence', 'sfence', 'clflush'],
};
export const MINE = Object.values(LAYERS).flat();
/** The interpreter's builds, of 32-bit code and of long mode's, for either memory. A locked
 * instruction's store is an atomic of wasm's, and SSE runs by its vectors. */
const RUNS = ['', '-m64'].flatMap(memory=>['', '64'].map(bits=>({
    file: new URL(`../src/interp-run${bits}${memory}.bytes.js`, import.meta.url),
    whole: memory !== '',
    own: ['-C', 'target-feature=+atomics,+simd128', '--check-cfg', 'cfg(long)',
        ...bits === '' ? [] : ['--cfg', 'long']] })));
/** Those neither emitter has code for: a region leaves before one, for the interpreter. */
export const LEFT = ['iret', 'in', 'cli', 'sti', 'fxsave', 'fxrstor', 'rdrand'];
/** An operation by a condition, by the name all sixteen have here. */
const CONDITIONAL = new Map(['j', 'set', 'cmov'].flatMap(op=>table.CONDITIONS.map(cc=>
    [`${op}${cc}`, `${op}cc`])));
const FAULTS = ['none', 'halt', 'trap', 'invalid', 'divide'];
const SIZES = { '': 0, b: 1, w: 2, v: 3, z: 3, d: 4, y: 7, ss: 4, q: 5, sd: 5, ps: 6, pd: 6, dq: 6,
    x: 6 };
/** The sizes of the memory forms that name their own: `FIXED_SIZES` of `decode.rs`. */
const FIXED_SIZES = [2, 4, 8, 10, 28, 108];
const FIXED = ['AL', 'CL', 'AX', 'DX', 'eAX', 'EAX', 'ECX', 'EDX'];
const CLASSES = { E: 1, M: 2, G: 3, Z: 4, O: 7, V: 0xa, P: 0xa, W: 0xb, Q: 0xb, U: 0xc, N: 0xc,
    S: 0xd, X: 0xf, Y: 0xf };

/** MMX's forms, and a string's destination apart from its source, by the bit past the size. */
const OTHER_FORM = /^[PQNY]/;

/** An operand form as a byte: its class above, its size or place below. @param {string} form */
function formCode(form){
    if (form === 'STi' || form === 'ST' || form === 'ST0')
    {
        return form === 'STi' ? 0xa9 : 0xa8;
    }
    if (form === 'XMM0')
    {
        return 0xa0;
    }
    if (/^m\d/.test(form) || form === 'Menv' || form === 'Msave')
    {
        // A size of its own, by its place in the decoder's list (`FIXED_SIZES`); 0x90 is the
        // constant 1.
        const bytes = form === 'Menv' ? 28 : form === 'Msave' ? 108
            : Number(/\d+/.exec(form)) / 8;
        const place = FIXED_SIZES.indexOf(bytes);
        if (place < 0)
        {
            throw new Error(`build-emit-rust: no size of ${bytes} bytes for the form ${form}`);
        }
        return 0x91 + place;
    }
    if (FIXED.includes(form))
    {
        return 0x80 | FIXED.indexOf(form);
    }
    if (form === '1' || form === 'Xlat')
    {
        return form === '1' ? 0x90 : 0xf0;
    }
    if (/^[CDEFGS]S$/.test(form))
    {
        return 0xe0 | ['ES', 'CS', 'SS', 'DS', 'FS', 'GS'].indexOf(form);
    }
    const size = form.slice(1);
    if (form[0] === 'I')
    {
        return 0x50 | { b: 1, bs: 2, w: 3, z: 4, zs: 5, v: 6 }[/** @type {'b'} */ (size)];
    }
    if (form[0] === 'J')
    {
        return 0x60 | (size === 'b' ? 1 : 3);
    }
    const kind = CLASSES[/** @type {'E'} */ (form[0])];
    const width = SIZES[/** @type {'b'} */ (size)];
    if (kind === undefined || width === undefined)
    {
        throw new Error(`build-emit-rust: no code for the operand form ${form}`);
    }
    return kind << 4 | (OTHER_FORM.test(form) ? 8 : 0) | width;
}

/** @param {any} entry */
const needsModrm = entry=>entry.forms.some((/** @type {string} */ form)=>
    /^(E[a-z]?$|G[a-z]$|M[a-z]*$|Q[a-z]$|W[a-z]+$|U[a-z]+$|N[a-z]$|V[a-z]+$|P[a-z]$|Sw$|STi$)/
        .test(form) || /^m\d/.test(form));

/**
 * The runtime routines a call is made as, by the number JavaScript tells a region's by, and what
 * each does: those of the host's own functions first, in `libm`'s order.
 */
function routineLines(){
    const kinds = [...routineKinds(RUNTIME_HELPERS).values()];
    const does = [...new Set([...LIBM, ...kinds.flatMap(kind=>kind.does ?? [])])];
    const bytes = (/** @type {readonly number[]} */ list = [])=>`&[${list.join(', ')}]`;
    return [
        '/// What a routine does.',
        'pub mod does {',
        ...does.map((name, at)=>`    pub const ${name.toUpperCase()}: u8 = ${at};`),
        `    /// Those below it are the host's own functions, by their number.`,
        `    pub const LIBM: usize = ${LIBM.length};`,
        '    /// Nothing but its body.', '    pub const NONE: u8 = 255;', '}', '',
        '/// A runtime routine a call is made as: the instructions formed before and after it, the',
        '/// registers it writes as bits, and what it takes off the stack.',
        'pub struct Kind {',
        '    pub name: &\'static [u8], pub does: u8, pub precise: bool,',
        '    pub lead: &\'static [u8], pub body: &\'static [u8],',
        '    pub writes: u8, pub pops: u8,', '}',
        `pub static ROUTINES: [Kind; ${kinds.length}] = [`,
        ...kinds.map(kind=>{
            const effects = kind.does === undefined ? { writes: [], esp: 0 }
                : CRT_EFFECTS[kind.does];
            // One that moves the stack by a count it reads leaves a pointer not known.
            const writes = [...effects.writes, ...effects.esp === null ? [4] : []]
                .reduce((all, r)=>all | 1 << r, 0);
            const name = kind.does ?? '';
            return `    Kind { name: b"${name}", does: ${kind.does === undefined ? 'does::NONE'
                : `does::${kind.does.toUpperCase()}`}, precise: ${kind.precise === true}, lead: ${
                bytes(kind.lead)}, body: ${bytes(kind.body)}, writes: ${writes}, pops: ${
                effects.esp ?? 0} },`;
        }), '];', '',
    ];
}

/** Where the state block's fields lie in a width's layouts (`State` of `width.rs`), from its start.
 * @param {32 | 64} bits */
function stateLines(bits){
    const layout = /** @type {any} */ (ownLayout({ ramSize: 1 << 20, bits }));
    const { kind, res, op1, op2, cin } = recordOffsets(layout);
    const record = [kind, res, op1, op2, cin].map(at=>layout.flagRecord - layout.regs + at);
    const fields = ['eip', 'previousIp', 'eflags', 'x87', 'x87Top', 'x87Empty', 'x87Control',
        'x87Status', 'x87Exact', 'xmm', 'mxcsr', 'fsBase', 'gsBase', 'counter', 'origin', 'stackLo',
        'stackHi', 'stackSafe', 'stackRoom', 'nanFirst', 'tsc'];
    const at = (/** @type {string} */ name)=>(layout[name] < 0 ? 0 : layout[name] - layout.regs);
    return [`/// The state block's fields at ${bits} bits.`,
        `pub static STATE_${bits}: crate::state::State = crate::state::State {`,
        `    record: [${record.join(', ')}],`,
        ...fields.map(name=>`    ${name.replace(/[A-Z](?=[a-z])/g, one=>`_${one.toLowerCase()}`)}: ${
            at(name)},`),
        '};', ''];
}

/** A module of `places.rs`: each number by its name, of one type. @param {string} name
 * @param {string} doc @param {'u32' | 'i32' | 'i64'} type @param {Record<string, number>} of */
const placeLines = (name, doc, type, of)=>[`/// ${doc}`, `pub mod ${name} {`,
    ...Object.entries(of).map(([one, value])=>
        `    pub const ${one}: ${type} = ${type === 'i32' ? value | 0 : value};`), '}', ''];

/**
 * `places.rs`: the numbers the JavaScript has names for, by which translated code reaches the
 * tables, the state page and a frame's entry. None is written in the Rust by hand
 * (`tools/checks/check-emit-places.mjs`).
 */
export function placesOf(){
    const { orderOf, ...record } = NanRecord;
    const orders = Object.fromEntries(['FAULT', 'RESULT', 'LOAD', 'STORE'].map(name=>
        [`${name}_ORDER`, orderOf[/** @type {any} */ (record)[name]]]));
    return [...LICENSE, '// Generated by scripts/build-emit-rust.mjs from runtime/layout.js and what it names:',
        '// run it again after changing them, never edit this file.', '',
        // What a layer has no use for yet is a name all the same.
        '#![allow(dead_code)]', '',
        ...placeLines('call_stack', 'The return stack, in the state page (`CallStack`).', 'u32',
            CallStack),
        ...placeLines('call_profile', 'The indirect calls\' profile (`CallProfile`).', 'u32',
            CallProfile),
        ...placeLines('nan_record', 'A NaN hunt\'s record in the state page (`NanRecord`).', 'u32',
            { ...record, ...orders }),
        ...placeLines('entry_slot', 'A slot of the entry hash (`EntrySlot`).', 'u32',
            { ...EntrySlot, BYTES: Tables.HASH_SLOT }),
        ...placeLines('entry_hash', 'How an address finds its slot (`slotOf` of `entries.js`).',
            'i32', { BLOCK: HASH_BLOCK, WITHIN: HASH_WITHIN, FACTOR: HASH_FACTOR, NEAR: HASH_NEAR,
                BLOCK_SHIFT, USED_SHIFT, ANY_TOP }),
        ...placeLines('tier', 'The interpreter\'s tier in the function table.', 'i32',
            { SLOT: TIER_SLOT, ENTRY: TIER_ENTRY }),
        ...placeLines('block_slot', 'A slot of the block profile (`BlockSlot`).', 'u32',
            { ...BlockSlot, BYTES: Tables.BLOCK_SLOT, COUNT_OF: Tables.BLOCK_SLOTS }),
        ...placeLines('transfer_slot', 'A slot of the transfers\' targets (`TransferSlot`).', 'u32',
            { ...TransferSlot, BYTES: Tables.TRANSFER_SLOT }),
        ...placeLines('mechanism', 'What is counted beside the blocks (`Mechanism`).', 'u32',
            { ...Mechanism, COUNT: Tables.MECHANISMS }),
        ...placeLines('sampled', 'Which calls are kept (`sampleCall`).', 'i32',
            { HASH: CALL_HASH, SHIFT: Math.log2(CALL_STRIDE) }),
        ...placeLines('page', 'A page\'s flags (`PageFlag`).', 'i32', PageFlag),
        ...placeLines('page_code', 'Where on a page its code lies, by granules.', 'u32',
            { GRANULE_SHIFT: Tables.CODE_GRANULE_SHIFT }),
        ...placeLines('frame', 'A frame entry\'s bits under its delta, Cellar\'s.', 'i32',
            { ENTRY_BITS: FRAME_ENTRY_BITS, CHECK: FRAME_CHECK, SEAM: FRAME_SEAM,
                CLOSED: FRAME_CLOSED, OUT: FRAME_OUT, TRIMMED: FRAME_TRIMMED }),
        ...placeLines('reach', 'How far an access goes by a look at another\'s.', 'i64',
            { NULL_RANGE, WIDEST, STACK_SLACK }),
        ...placeLines('window', 'What the window\'s helper is told beside the last byte.', 'i32',
            { BY_TABLE })].join('\n');
}

/** What `translatesLong` asks of an operation, by the name the Rust has for each. The jumps, sets
 * and moves by a condition are among its own.
 * @type {[string, Set<string>][]} */
const LONG_FACTS = [['OWN', new Set([...LONG_OPS, 'jcc', 'setcc', 'cmovcc'])], ['LOCKED', LOCKABLE],
    ['X87_LEFT', X87_LEFT], ['STRING', STRING_OPS], ['SIMD_LEFT', LONG_SIMD_LEFT],
    ['SIMD_QUAD', LONG_SIMD_QUAD]];

/** Numbers as lines of a table's rows. @param {number[]} values */
const rowLines = values=>Array.from({ length: Math.ceil(values.length / 24) }, (_, k)=>
    `        ${values.slice(24 * k, 24 * k + 24).join(', ')},`);

/** The number of an opcode of long mode's lists by its text: `Ins::opcode` of `decode.rs`.
 * @param {string} text  a byte, one after `0f`, either with a group's row */
function numberOf(text){
    const [, two, byte, row] = /** @type {RegExpExecArray} */ (
        /^(0f )?([0-9a-f]{2})(?: \/(\d))?$/.exec(text));
    return (two === undefined ? 0 : 256) | parseInt(byte, 16)
        | (row === undefined ? 0 : Number(row) + 1 << 9);
}

/** `tables.rs`, and the operations' names by the number the Rust gives each. */
export function tablesOf(){
    const names = [...MINE, ...LEFT];
    /** @type {Set<number>} */
    const met = new Set();
    /** @type {string[]} */
    const entries = [];
    /** @type {Map<any, number>} */
    const known = new Map();
    /** @type {{ groups: number[][], prefixed: number[][], byMod: number[][] }} */
    const { groups, prefixed, byMod } = { groups: [], prefixed: [], byMod: [] };
    /** @param {string} op @param {number} [cc] */
    const opOf = (op, cc)=>{
        const at = names.indexOf(cc !== undefined && CONDITIONAL.get(op) || op);
        if (at < 0)
        {
            throw new Error(`${op}: neither emitted (LAYERS) nor known to be left (LEFT)`);
        }
        met.add(at);
        return at;
    };
    /** Where the decoder goes from a place in a map: nothing, a refusal, a row, or a choice.
     * @param {any} entry @returns {number} */
    const refer = entry=>{
        if (entry === null || entry === undefined)
        {
            return 0;
        }
        if (entry === table.SYS)
        {
            return 1;
        }
        const held = known.get(entry);
        if (held !== undefined)
        {
            return held;
        }
        let at;
        if (entry instanceof table.Group)
        {
            at = 0x4000 | groups.push(entry.entries.map(refer)) - 1;
        }
        else if (entry instanceof table.Prefixed)
        {
            const { variants } = /** @type {any} */ (entry);
            at = 0x8000 | prefixed.push(['', '66', 'f3', 'f2'].map(key=>refer(variants[key]))) - 1;
        }
        else if (entry instanceof table.ByMod)
        {
            at = 0xc000 | byMod.push([refer(entry.memory), refer(entry.register)]) - 1;
        }
        else
        {
            const { op, forms, flags: { r, w, u }, faults, cc = 255 } = entry;
            const codes = [0, 1, 2].map(k=>(forms[k] === undefined ? 0 : formCode(forms[k])));
            // The string compares' implied operands past the third are left out: the JavaScript's.
            const n = Math.min(forms.length, 3);
            at = 2 + entries.push(`    Entry { op: ${opOf(op, entry.cc)}, n: ${n},`
                + ` forms: [${codes}], modrm: ${needsModrm(entry)}, r: ${r}, w: ${w}, u: ${u},`
                + ` faults: ${FAULTS.indexOf(faults)}, cc: ${cc} },`) - 1;
        }
        known.set(entry, at);
        return at;
    };
    /** @param {string} name @param {number[]} values */
    const words = (name, values)=>{
        const lines = [];
        for (let at = 0; at < values.length; at += 16)
        {
            lines.push(`    ${values.slice(at, at + 16).join(', ')},`);
        }
        return `pub static ${name}: [u16; ${values.length}] = [\n${lines.join('\n')}\n];\n`;
    };
    /** @param {string} name @param {number[][]} listed @param {number} width */
    const rows = (name, listed, width)=>[
        `pub static ${name}: [[u16; ${width}]; ${listed.length}] = [`,
        ...listed.map(row=>`    [${row.join(', ')}],`), '];', ''].join('\n');
    const maps = [
        words('ONE', table.ONE_BYTE.map(refer)), words('TWO', table.TWO_BYTE.map(refer)),
        words('THREE_38', table.THREE_BYTE_38.map(refer)),
        words('THREE_3A', table.THREE_BYTE_3A.map(refer)),
        words('X87_MEM', table.X87.flatMap(({ mem })=>mem.map(refer))),
        words('X87_REG', table.X87.flatMap(({ reg })=>Array.from({ length: 64 },
            (_, k)=>refer(/** @type {any} */ (reg)[0xc0 + k])))),
    ];
    const numbers = (/** @type {Iterable<string>} */ texts)=>[...texts].map(numberOf)
        .sort((a, b)=>a - b);
    const long = [
        '/// Long mode: the one-byte opcodes it dropped; the near branches, of 64 bits whatever the',
        '/// prefixes say, and the stack operations, of 64 or 16, by their opcodes (`Ins::opcode`);',
        '/// and the rows of those it has of its own.',
        'pub mod long {',
        `    pub static INVALID: [u16; ${LONG_INVALID.size}] = [${[...LONG_INVALID]}];`,
        `    pub static BRANCHES: [u16; ${LONG_BRANCHES.size}] = [${numbers(LONG_BRANCHES)}];`,
        `    pub static STACK: [u16; ${LONG_STACK.size}] = [${numbers(LONG_STACK)}];`,
        `    pub const MOVSXD: u16 = ${refer(MOVSXD)};`,
        `    pub const XCHG_R8: u16 = ${refer(XCHG_R8)};`,
        `    pub const CMPXCHG16B: u16 = ${refer(CMPXCHG16B)};`,
        '    /// Of each operation, as bits, what decides whether the emitter has it (`long-ops.js`).',
        ...LONG_FACTS.map(([name], bit)=>`    pub const ${name}: u8 = ${1 << bit};`),
        `    pub static OPS: [u8; ${names.length}] = [`,
        ...rowLines(names.map(name=>LONG_FACTS.reduce((all, [, ops], bit)=>
            (ops.has(name) ? all | 1 << bit : all), 0))),
        '    ];',
        '}', '',
    ];
    // A routine is a call's, made one as the region is formed.
    const unknown = names.filter((name, at)=>!met.has(at) && !LAYERS.calls.includes(name));
    if (unknown.length > 0)
    {
        throw new Error(`${unknown.join(', ')}: no operation of the decoder's`);
    }
    const leaves = Object.entries(CPUID_LEAVES).flatMap(([leaf, entry])=>
        ('eax' in entry ? [[0xffffffff, entry]] : Object.entries(entry)).map(([part, answer])=>{
            const { eax, ebx, ecx, edx } = /** @type {import('../src/cpuid.js').CpuidAnswer} */ (
                answer);
            return [Number(leaf), Number(part), eax, ebx, ecx, edx];
        }));
    const text = [
        ...LICENSE,
        '// Generated by scripts/build-emit-rust.mjs from decode/table.js and helpers.js: run it',
        '// again after changing them, never edit this file.',
        '',
        '/// An instruction\'s row: its operation, its operand forms, the flags it reads, writes and',
        '/// leaves undefined, what it may raise and its condition.',
        'pub struct Entry {',
        '    pub op: u16, pub n: u8, pub forms: [u8; 3], pub modrm: bool,',
        '    pub r: u16, pub w: u16, pub u: u16, pub faults: u8, pub cc: u8,',
        '}',
        '',
        ...names.map((name, at)=>`pub const ${name.toUpperCase()}: u16 = ${at};`),
        ...Object.entries(LAYERS).slice(1).map(([name, ops])=>`pub const ${name.toUpperCase()}: `
            + `core::ops::Range<u16> = ${MINE.indexOf(ops[0])}..${
                MINE.indexOf(ops[0]) + ops.length};`),
        ...routineLines(),
        ...[32, 64].flatMap(bits=>stateLines(/** @type {32 | 64} */ (bits))),
        `/// The operations below this one are emitted here.\npub const MINE: u16 = ${MINE.length};`,
        '',
        "/// The vector operations by their number after wasm's prefix (`wasm/simd.js`).",
        'pub mod simd {',
        ...Object.entries(SIMD).map(([name, code])=>`    pub const ${
            name.replaceAll(/(?<=[a-z0-9])[A-Z]/g, '_$&').toUpperCase()}: u32 = ${code};`),
        '}',
        '',
        '/// The selectors the segment registers hold.',
        `pub const SELECTORS: [u32; 6] = [${table.SELECTORS.join(', ')}];`,
        '',
        '/// What the processor answers of itself (`cpuid.js`), by leaf and subleaf, all ones where',
        '/// it has none: eax, ebx, ecx and edx.',
        'pub mod system {',
        `    pub static LEAVES: [[u32; 6]; ${leaves.length}] = [`,
        ...leaves.map(row=>`        [${row.join(', ')}],`),
        '    ];',
        '}',
        '',
        `pub static ENTRIES: [Entry; ${entries.length}] = [\n${entries.join('\n')}\n];\n`,
        ...long,
        rows('GROUPS', groups, 8), rows('PREFIXED', prefixed, 4), rows('BY_MOD', byMod, 2),
        ...maps,
        '',
    ].join('\n');
    return { text, names };
}

/** The sources' digest: every Rust file of the emitter, by name, with LF line ends. */
export function digestOf(){
    const hash = createHash('sha256');
    for (const file of readdirSync(SOURCES).filter(name=>name.endsWith('.rs')).sort())
    {
        hash.update(`${file}\n`).update(readFileSync(new URL(file, SOURCES), 'utf8')
            .replaceAll('\r\n', '\n'));
    }
    return hash.digest('hex');
}

/** What a position-independent module asks for (`dylink.0`): bytes, and places in a table.
 * @param {Uint8Array<ArrayBuffer>} bytes */
function placeOf(bytes){
    const [found] = WebAssembly.Module.customSections(new WebAssembly.Module(bytes), 'dylink.0');
    const section = new Uint8Array(found);
    let at = 0;
    const next = ()=>{
        let value = 0;
        for (let shift = 0; ; shift += 7)
        {
            const byte = section[at++];
            value |= (byte & 0x7f) << shift;
            if (byte < 0x80)
            {
                return value;
            }
        }
    };
    // Its first part: a kind, a length, the memory's size and alignment, the table's.
    if (next() !== 1)
    {
        throw new Error('build-emit-rust: no memory information in the module');
    }
    next();
    const [statics, align, places] = [next(), next(), next()];
    if (align > 4)
    {
        throw new Error(`build-emit-rust: statics aligned to 2^${align}, past 16`);
    }
    return { statics, places };
}

/** @param {Uint8Array} bytes */
const sha256 = bytes=>createHash('sha256').update(bytes).digest('hex');

/** Whether the module is whole and of the sources as they are. */
function isBuilt(){
    const held = existsSync(BUILT) ? readFileSync(BUILT, 'utf8') : '';
    return held.includes(`SOURCE_SHA256 = '${digestOf()}'`)
        && FILES.every(file=>existsSync(file) && held.includes(sha256(readFileSync(file))))
        && existsSync(NAMES)
        && RUNS.map(({ file })=>file).every(file=>existsSync(file)
            && readFileSync(file, 'utf8').includes(`SOURCE_SHA256 = '${digestOf()}'`))
        && !/^(<{7}|={7}|>{7})/m.test(held);
}

/** Whether the compiler the bytes are of is here: the version it names, null for none. */
export function compilerHere(){
    try
    {
        return execFileSync('rustc', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] })
            .toString().trim();
    }
    catch {
        return null;
    }
}
export { FILES, RUNS, RUSTC };

/**
 * Every file the sources make, by where it lies, and what a build says of itself. Nothing is
 * written: the gate compares them with those kept.
 * @returns {{ files: Map<URL, string | Uint8Array>, said: string }}
 */
export function made(){
    const { names } = tablesOf();
    const compiler = compilerHere();
    if (compiler?.split(' ')[1] !== RUSTC)
    {
        throw new Error(`build-emit-rust: the bytes are rustc ${RUSTC}'s, not ${compiler}'s`);
    }
    /** @type {Map<URL, string | Uint8Array>} */
    const files = new Map();
    const dir = mkdtempSync(join(tmpdir(), 'emit-rust-'));
    try
    {
        const emitters = [narrow(dir, LIBRARY), wide(dir, LIBRARY)].map((bytes, k)=>{
            // As a run links it: compiled as it is fetched, no thread can change it then.
            const shared = withSharedMemoryImport(bytes);
            files.set(FILES[k], shared);
            return { ...placeOf(bytes), shared };
        });
        files.set(BUILT, [
            ...LICENSE,
            '// Generated by scripts/build-emit-rust.mjs from emit-rust/: run it again after',
            '// changing the sources, never edit this file.',
            '',
            '/** The SHA-256 of the sources these modules were built from. */',
            `export const SOURCE_SHA256 = '${digestOf()}';`,
            '',
            '/** The compiler that built them. */',
            `export const COMPILER = '${compiler}';`,
            '',
            '/** `emit-rust.wasm`, and `emit-rust64.wasm` for a memory of 64-bit addresses: the',
            ' * SHA-256 of the file, the bytes its statics take, the places its functions take in',
            ' * a table. */',
            'export const BUILDS = Object.freeze([',
            ...emitters.flatMap(({ shared, statics, places }, k)=>[
                `    { wide: ${k === 1}, sha256: '${sha256(shared)}',`,
                `        statics: ${statics}, table: ${places} },`]),
            ']);',
            '',
        ].join('\n'));
        files.set(NAMES, [
            ...LICENSE,
            '// Generated by scripts/build-emit-rust.mjs from emit-rust/: run it again after',
            '// changing the sources, never edit this file.',
            '',
            '/** The operations by the number `decode.rs` gives each. */',
            'export const OPERATIONS = `',
            names.join(' ').replace(/(.{1,95})( |$)/g, '$1\n').trim(),
            '`.trim().split(/\\s/);',
            '',
        ].join('\n'));
        const run = RUNS.map(({ file, whole, own })=>{
            const bytes = (whole ? wide : narrow)(dir, RUN, own);
            const place = placeOf(bytes);
            files.set(file, textOf(bytes, place.statics, compiler));
            return { shared: bytes, ...place };
        });
        const sizes = [...emitters, ...run].map(({ shared, statics })=>
            `${shared.length} bytes, statics ${statics}`);
        return { files, said: `${sizes.join('; ')}; ${compiler}` };
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

function build(){
    writeFileSync(new URL('tables.rs', SOURCES), tablesOf().text);
    writeFileSync(new URL('places.rs', SOURCES), placesOf());
    if (process.argv.includes('--tables') || process.argv.includes('--changed') && isBuilt())
    {
        return;
    }
    const { files, said } = made();
    files.forEach((bytes, file)=>writeFileSync(file, bytes));
    console.log(`emit-rust: ${said}`);
}

/** What either build is compiled with, past what its target is. */
const FLAGS = ['-C', 'target-feature=+bulk-memory,+mutable-globals',
    // Position-independent, in a memory it is given: as the interpreter's tier is.
    '-C', 'relocation-model=pic', '-C', 'link-arg=--experimental-pic', '-C', 'link-arg=-shared',
    '-C', 'link-arg=--import-memory',
    // The same bytes wherever the tree lies.
    `--remap-path-prefix=${fileURLToPath(SOURCES)}=`];
/** The compiler's own library where its sources lie on this machine (`rust-src`): a panic in it
 * names its file, by that place, and the bytes were another's wherever the compiler is installed
 * otherwise. Told as the compiler tells it with no sources there. */
const ownLibrary = ()=>{
    const sysroot = execFileSync('rustc', ['--print', 'sysroot']).toString().trim();
    const commit = /commit-hash: (\w+)/.exec(execFileSync('rustc', ['-vV']).toString())?.[1];
    const library = join(sysroot, 'lib', 'rustlib', 'src', 'rust', 'library');
    return { library, named: `--remap-path-prefix=${library}=/rustc/${commit}/library` };
};
/** The roots: the translator's, and the interpreter's. */
const [LIBRARY, RUN] = ['lib.rs', 'run.rs'].map(name=>
    fileURLToPath(new URL(name, SOURCES)));

/** What is read as text as a module of JavaScript.
 * @param {Uint8Array} bytes @param {number} statics @param {string} compiler */
const textOf = (bytes, statics, compiler)=>[
    ...LICENSE,
    '// Generated by scripts/build-emit-rust.mjs from emit-rust/: run it again after',
    '// changing the sources, never edit this file.',
    '',
    '/** The SHA-256 of the sources this module was built from. */',
    `export const SOURCE_SHA256 = '${digestOf()}';`,
    '',
    '/** The compiler that built it. */',
    `export const COMPILER = '${compiler}';`,
    '',
    '/** The bytes its statics take. */',
    `export const STATICS = ${statics};`,
    '',
    '/** The module, base64. */',
    'export const MODULE_BASE64 = [',
    ...(/** @type {string[]} */ (Buffer.from(bytes).toString('base64').match(/.{1,92}/g)))
        .map(line=>`    '${line}',`),
    "].join('');",
    '',
].join('\n');

/** @param {string} dir @param {string} root @param {string[]} [own]  what this root asks beside */
function narrow(dir, root, own = []){
    const out = join(dir, 'emit.wasm');
    execFileSync('rustc', ['--edition', '2021', '--crate-type', 'cdylib', '--target',
        'wasm32-unknown-unknown', '-C', 'opt-level=3', '-C', 'panic=abort', '-C', 'lto=fat',
        '-C', 'codegen-units=1', '-C', 'strip=symbols', '-C', 'overflow-checks=off', ...FLAGS,
        ownLibrary().named, ...own,
        '-D', 'warnings', '-o', out, root], { stdio: 'inherit' });
    return readFileSync(out);
}

/**
 * The same sources for a memory of 64-bit addresses. No library of its own comes with the compiler
 * for that target: `core` is built from its sources (`rustup component add rust-src`), which the
 * compiler does under a switch of its nightly's. The switch is this script's alone.
 * @param {string} dir @param {string} root @param {string[]} [own]
 */
function wide(dir, root, own = []){
    const { library, named } = ownLibrary();
    if (!existsSync(library))
    {
        throw new Error('build-emit-rust: rustc has no sources of its library:'
            + ' run `rustup component add rust-src`');
    }
    writeFileSync(join(dir, 'Cargo.toml'), `[package]
name = "emit"
version = "0.0.0"
edition = "2021"
[lib]
path = ${JSON.stringify(root)}
crate-type = ["cdylib"]
[profile.release]
opt-level = 3
panic = "abort"
lto = "fat"
codegen-units = 1
strip = "symbols"
overflow-checks = false
`);
    const target = 'wasm64-unknown-unknown';
    execFileSync('cargo', ['rustc', '--quiet', '--release', '-Zbuild-std=core', '--target', target,
        '--', '-D', 'warnings'], { cwd: dir, stdio: 'inherit', env: { ...process.env,
        RUSTC_BOOTSTRAP: '1', CARGO_TARGET_DIR: join(dir, 'target'),
        CARGO_ENCODED_RUSTFLAGS: [...FLAGS, ...own, named].join('\x1f') } });
    return readFileSync(join(dir, 'target', target, 'release', 'emit.wasm'));
}

if (isMain(import.meta.url))
{
    build();
}
