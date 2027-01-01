/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The instruction stream of Shader Model 4 and 5, decoded. An opcode token carries its
//! instruction's length, so one not known here is stepped over and kept by its number. A register
//! has no type: what reads it says what its bits are.
use alloc::vec::Vec;
use core::cell::Cell;

/// The opcodes, as the token format numbers them.
pub mod op {
    macro_rules! opcodes {
        ($($name:ident = $number:literal,)*) => {
            // The format's numbers, met here by name or in a range.
            $(#[allow(dead_code)]
            pub const $name: u32 = $number;)*
            /// What an opcode is called, for what is said of it.
            pub fn name(opcode: u32) -> Option<&'static str> {
                match opcode {
                    $($number => Some(stringify!($name)),)*
                    _ => None,
                }
            }
        };
    }
    opcodes! {
        ADD = 0, AND = 1, BREAK = 2, BREAKC = 3, CALL = 4, CALLC = 5, CASE = 6, CONTINUE = 7,
        CONTINUEC = 8, CUT = 9, DEFAULT = 10, DERIV_RTX = 11, DERIV_RTY = 12, DISCARD = 13,
        DIV = 14, DP2 = 15, DP3 = 16, DP4 = 17, ELSE = 18, EMIT = 19, EMITTHENCUT = 20,
        ENDIF = 21, ENDLOOP = 22, ENDSWITCH = 23, EQ = 24, EXP = 25, FRC = 26, FTOI = 27,
        FTOU = 28, GE = 29, IADD = 30, IF = 31, IEQ = 32, IGE = 33, ILT = 34, IMAD = 35,
        IMAX = 36, IMIN = 37, IMUL = 38, INE = 39, INEG = 40, ISHL = 41, ISHR = 42, ITOF = 43,
        LABEL = 44, LD = 45, LD_MS = 46, LOG = 47, LOOP = 48, LT = 49, MAD = 50, MIN = 51,
        MAX = 52, CUSTOMDATA = 53, MOV = 54, MOVC = 55, MUL = 56, NE = 57, NOP = 58, NOT = 59,
        OR = 60, RESINFO = 61, RET = 62, RETC = 63, ROUND_NE = 64, ROUND_NI = 65, ROUND_PI = 66,
        ROUND_Z = 67, RSQ = 68, SAMPLE = 69, SAMPLE_C = 70, SAMPLE_C_LZ = 71, SAMPLE_L = 72,
        SAMPLE_D = 73, SAMPLE_B = 74, SQRT = 75, SWITCH = 76, SINCOS = 77, UDIV = 78, ULT = 79,
        UGE = 80, UMUL = 81, UMAD = 82, UMAX = 83, UMIN = 84, USHR = 85, UTOF = 86, XOR = 87,
        DCL_RESOURCE = 88, DCL_CONSTANT_BUFFER = 89, DCL_SAMPLER = 90, DCL_INDEX_RANGE = 91,
        DCL_GS_OUTPUT_PRIMITIVE_TOPOLOGY = 92, DCL_GS_INPUT_PRIMITIVE = 93,
        DCL_MAX_OUTPUT_VERTEX_COUNT = 94, DCL_INPUT = 95, DCL_INPUT_SGV = 96, DCL_INPUT_SIV = 97,
        DCL_INPUT_PS = 98, DCL_INPUT_PS_SGV = 99, DCL_INPUT_PS_SIV = 100, DCL_OUTPUT = 101,
        DCL_OUTPUT_SGV = 102, DCL_OUTPUT_SIV = 103, DCL_TEMPS = 104, DCL_INDEXABLE_TEMP = 105,
        DCL_GLOBAL_FLAGS = 106, LOD = 108, GATHER4 = 109, SAMPLE_POS = 110, SAMPLE_INFO = 111,
        HS_DECLS = 113, HS_CONTROL_POINT_PHASE = 114, HS_FORK_PHASE = 115, HS_JOIN_PHASE = 116,
        EMIT_STREAM = 117, CUT_STREAM = 118, EMITTHENCUT_STREAM = 119, INTERFACE_CALL = 120,
        BUFINFO = 121, DERIV_RTX_COARSE = 122, DERIV_RTX_FINE = 123, DERIV_RTY_COARSE = 124,
        DERIV_RTY_FINE = 125, GATHER4_C = 126, GATHER4_PO = 127, GATHER4_PO_C = 128, RCP = 129,
        F32TOF16 = 130, F16TOF32 = 131, UADDC = 132, USUBB = 133, COUNTBITS = 134,
        FIRSTBIT_HI = 135, FIRSTBIT_LO = 136, FIRSTBIT_SHI = 137, UBFE = 138, IBFE = 139,
        BFI = 140, BFREV = 141, SWAPC = 142, DCL_STREAM = 143, DCL_FUNCTION_BODY = 144,
        DCL_FUNCTION_TABLE = 145, DCL_INTERFACE = 146, DCL_INPUT_CONTROL_POINT_COUNT = 147,
        DCL_OUTPUT_CONTROL_POINT_COUNT = 148, DCL_TESS_DOMAIN = 149, DCL_TESS_PARTITIONING = 150,
        DCL_TESS_OUTPUT_PRIMITIVE = 151, DCL_HS_MAX_TESSFACTOR = 152,
        DCL_HS_FORK_PHASE_INSTANCE_COUNT = 153, DCL_HS_JOIN_PHASE_INSTANCE_COUNT = 154,
        DCL_THREAD_GROUP = 155, DCL_UAV_TYPED = 156, DCL_UAV_RAW = 157, DCL_UAV_STRUCTURED = 158,
        DCL_TGSM_RAW = 159, DCL_TGSM_STRUCTURED = 160, DCL_RESOURCE_RAW = 161,
        DCL_RESOURCE_STRUCTURED = 162, LD_UAV_TYPED = 163, STORE_UAV_TYPED = 164, LD_RAW = 165,
        STORE_RAW = 166, LD_STRUCTURED = 167, STORE_STRUCTURED = 168, ATOMIC_AND = 169,
        ATOMIC_OR = 170, ATOMIC_XOR = 171, ATOMIC_CMP_STORE = 172, ATOMIC_IADD = 173,
        ATOMIC_IMAX = 174, ATOMIC_IMIN = 175, ATOMIC_UMAX = 176, ATOMIC_UMIN = 177,
        IMM_ATOMIC_ALLOC = 178, IMM_ATOMIC_CONSUME = 179, IMM_ATOMIC_IADD = 180,
        IMM_ATOMIC_AND = 181, IMM_ATOMIC_OR = 182, IMM_ATOMIC_XOR = 183, IMM_ATOMIC_EXCH = 184,
        IMM_ATOMIC_CMP_EXCH = 185, IMM_ATOMIC_IMAX = 186, IMM_ATOMIC_IMIN = 187,
        IMM_ATOMIC_UMAX = 188, IMM_ATOMIC_UMIN = 189, SYNC = 190, DADD = 191, DMAX = 192,
        DMIN = 193, DMUL = 194, DEQ = 195, DGE = 196, DLT = 197, DNE = 198, DMOV = 199,
        DMOVC = 200, DTOF = 201, FTOD = 202, EVAL_SNAPPED = 203, EVAL_SAMPLE_INDEX = 204,
        EVAL_CENTROID = 205, DCL_GS_INSTANCE_COUNT = 206, ABORT = 207, DEBUG_BREAK = 208,
        DDIV = 210, DFMA = 211, DRCP = 212, MSAD = 213, DTOI = 214, DTOU = 215, ITOD = 216,
        UTOD = 217,
    }
}

/// What an operand names.
pub mod file {
    pub const TEMP: u32 = 0;
    pub const INPUT: u32 = 1;
    pub const OUTPUT: u32 = 2;
    pub const INDEXABLE_TEMP: u32 = 3;
    pub const IMMEDIATE32: u32 = 4;
    pub const IMMEDIATE64: u32 = 5;
    pub const RESOURCE: u32 = 7;
    pub const CONSTANT_BUFFER: u32 = 8;
    pub const IMMEDIATE_CONSTANT_BUFFER: u32 = 9;
    pub const INPUT_PRIMITIVE_ID: u32 = 11;
    pub const OUTPUT_DEPTH: u32 = 12;
    pub const NULL: u32 = 13;
    pub const RASTERIZER: u32 = 14;
    pub const OUTPUT_COVERAGE_MASK: u32 = 15;
    pub const FUNCTION_BODY: u32 = 17;
    pub const OUTPUT_CONTROL_POINT_ID: u32 = 22;
    pub const INPUT_FORK_INSTANCE_ID: u32 = 23;
    pub const INPUT_JOIN_INSTANCE_ID: u32 = 24;
    pub const INPUT_CONTROL_POINT: u32 = 25;
    pub const OUTPUT_CONTROL_POINT: u32 = 26;
    pub const INPUT_PATCH_CONSTANT: u32 = 27;
    pub const INPUT_DOMAIN_POINT: u32 = 28;
    pub const THIS_POINTER: u32 = 29;
    pub const UNORDERED_ACCESS_VIEW: u32 = 30;
    pub const THREAD_GROUP_SHARED_MEMORY: u32 = 31;
    pub const INPUT_THREAD_ID: u32 = 32;
    pub const INPUT_THREAD_GROUP_ID: u32 = 33;
    pub const INPUT_THREAD_ID_IN_GROUP: u32 = 34;
    pub const INPUT_COVERAGE_MASK: u32 = 35;
    pub const INPUT_THREAD_ID_IN_GROUP_FLATTENED: u32 = 36;
    pub const INPUT_GS_INSTANCE_ID: u32 = 37;
    pub const OUTPUT_DEPTH_GREATER_EQUAL: u32 = 38;
    pub const OUTPUT_DEPTH_LESS_EQUAL: u32 = 39;
}

/// A source's modifier: its bits are what it does.
pub const NEGATED: u32 = 1;
pub const ABSOLUTE: u32 = 2;

/// The lanes in their own order.
pub const IDENTITY: u8 = 0xe4;

/// A register of an operand: a number, and the operand added to it by its place in the program.
#[derive(Clone, Copy, Default)]
pub struct Place {
    pub value: u32,
    pub relative: Option<u32>,
}

#[derive(Clone, Copy, Default)]
pub struct Operand {
    pub file: u32,
    pub mask: u8,
    /// The lanes read, two bits each from the lowest.
    pub order: u8,
    pub modifier: u32,
    places: [Place; 3],
    place_count: u8,
    immediate: [u32; 4],
    immediate_count: u8,
}

impl Operand {
    pub fn places(&self) -> &[Place] {
        &self.places[..self.place_count as usize]
    }
    pub fn immediate(&self) -> &[u32] {
        &self.immediate[..self.immediate_count as usize]
    }
    /// The register's own number, where it has one.
    pub fn number(&self) -> Option<u32> {
        self.places().first().map(|place| place.value)
    }
    /// The same operand naming one register outright.
    pub fn at(mut self, register: u32) -> Self {
        self.places[0] = Place { value: register, relative: None };
        self.place_count = 1;
        self
    }
}

#[derive(Clone, Copy)]
pub struct Instruction {
    pub opcode: u32,
    pub saturate: bool,
    /// Of the conditional forms: taken when the value is not zero.
    pub non_zero: bool,
    /// What the opcode keeps in its control bits.
    pub control: u32,
    operands: (u32, u32),
    /// The dwords past the operands, or a custom block's.
    extra: (u32, u32),
    /// A sample's immediate offset in texels.
    pub offset: Option<[i32; 3]>,
    /// Which of a function table's bodies `fcall` calls.
    pub site: u32,
    pub length: u32,
}

#[derive(Default)]
pub struct Program {
    pub code: Vec<Instruction>,
    pub operands: Vec<Operand>,
    extra: Vec<u32>,
    /// Whether the stream was read past its end, or an instruction asked for what it lacks: such a
    /// program is refused whole.
    pub damaged: Cell<bool>,
}

impl Program {
    pub fn operands_of(&self, instruction: &Instruction) -> &[Operand] {
        &self.operands[instruction.operands.0 as usize..instruction.operands.1 as usize]
    }
    pub fn extra_of(&self, instruction: &Instruction) -> &[u32] {
        &self.extra[instruction.extra.0 as usize..instruction.extra.1 as usize]
    }
    /// An operand the instruction cannot be without.
    pub fn operand(&self, instruction: &Instruction, at: usize) -> Operand {
        self.operands_of(instruction).get(at).copied().unwrap_or_else(|| {
            self.damaged.set(true);
            Operand::default()
        })
    }
    /// A dword it cannot be without.
    pub fn extra(&self, instruction: &Instruction, at: usize) -> u32 {
        self.extra_of(instruction).get(at).copied().unwrap_or_else(|| {
            self.damaged.set(true);
            0
        })
    }
    /// A register's number, of an operand that has to have one.
    pub fn number(&self, operand: &Operand) -> u32 {
        operand.number().unwrap_or_else(|| {
            self.damaged.set(true);
            0
        })
    }
}

struct Reader<'a> {
    tokens: &'a [u32],
    at: usize,
    program: Program,
    /// The operands of the instruction being read.
    row: Vec<Operand>,
}

/// How many operands follow an opcode, where it is not as many as its length holds.
fn arity(opcode: u32) -> usize {
    use op::*;
    match opcode {
        DCL_RESOURCE..=DCL_INDEX_RANGE | DCL_INPUT..=DCL_OUTPUT_SIV
        | DCL_UAV_TYPED..=DCL_RESOURCE_STRUCTURED | DCL_STREAM => 1,
        DCL_TEMPS..=DCL_GLOBAL_FLAGS
        | DCL_GS_OUTPUT_PRIMITIVE_TOPOLOGY..=DCL_MAX_OUTPUT_VERTEX_COUNT
        | DCL_THREAD_GROUP | DCL_GS_INSTANCE_COUNT
        | DCL_FUNCTION_BODY..=DCL_HS_JOIN_PHASE_INSTANCE_COUNT | SYNC => 0,
        _ => usize::MAX,
    }
}

impl Reader<'_> {
    fn next(&mut self) -> u32 {
        let token = self.tokens.get(self.at).copied().unwrap_or_else(|| {
            self.program.damaged.set(true);
            0
        });
        self.at += 1;
        token
    }

    fn operand(&mut self) -> Operand {
        let token = self.next();
        let mut modifier = 0;
        let mut extended = token >> 31 != 0;
        while extended {
            let extra = self.next();
            if extra & 0x3f == 1 {
                modifier = extra >> 6 & 0xff;
            }
            extended = extra >> 31 != 0;
        }
        let count = match token & 3 {
            2 => 4,
            count => count,
        };
        let field = (token >> 4) as u8;
        let (mut mask, mut order) = (0xf, IDENTITY);
        if count == 4 {
            match token >> 2 & 3 {
                0 => mask = field & 0xf,
                1 => order = field,
                _ => order = (field & 3) * 0x55,
            }
        }
        let mut operand = Operand { file: token >> 12 & 0xff, mask, order, modifier,
            ..Operand::default() };
        operand.immediate_count = match operand.file {
            file::IMMEDIATE32 => count.max(1) as u8,
            // One double or two, never four.
            file::IMMEDIATE64 => if count < 2 { 2 } else { 4 },
            _ => 0,
        };
        for k in 0..operand.immediate_count as usize {
            operand.immediate[k] = self.next();
        }
        for dimension in 0..token >> 20 & 3 {
            // 0 a dword, 1 two, 2 a register, 3 and 4 a register added to either. The high dword
            // means nothing in a register file this small.
            let form = token >> (22 + dimension * 3) & 7;
            let mut place = Place::default();
            if matches!(form, 0 | 1 | 3 | 4) {
                place.value = self.next();
                self.at += matches!(form, 1 | 4) as usize;
            }
            if form >= 2 {
                let relative = self.operand();
                place.relative = Some(self.program.operands.len() as u32);
                self.program.operands.push(relative);
            }
            operand.places[dimension as usize] = place;
            operand.place_count += 1;
        }
        operand
    }

    fn custom(&mut self, token: u32) {
        let start = self.at;
        self.at += 1;
        let length = self.next();
        let first = self.program.extra.len() as u32;
        let end = start.saturating_add(length as usize).min(self.tokens.len());
        self.program.extra.extend_from_slice(self.tokens.get(start + 2..end).unwrap_or(&[]));
        self.program.code.push(Instruction {
            opcode: op::CUSTOMDATA,
            saturate: false,
            non_zero: false,
            control: token >> 11,
            operands: (0, 0),
            extra: (first, self.program.extra.len() as u32),
            offset: None,
            site: 0,
            length,
        });
        self.at = start.saturating_add(length.max(2) as usize);
    }

    fn instruction(&mut self, token: u32) {
        let start = self.at;
        let opcode = token & 0x7ff;
        let end = start + (token >> 24 & 0x7f).max(1) as usize;
        self.at += 1;
        let first = self.program.extra.len() as u32;
        let mut offset = None;
        let mut extended = token >> 31 != 0;
        while extended && self.at < end {
            let extra = self.next();
            self.program.extra.push(extra);
            extended = extra >> 31 != 0;
            if extra & 0x3f == 1 {
                offset = Some([9, 13, 17].map(|shift| ((extra >> shift) as i32) << 28 >> 28));
            }
        }
        let site = if opcode == op::INTERFACE_CALL && self.at < end { self.next() } else { 0 };
        // The operands an operand is indexed by are kept before all of the instruction's own.
        self.row.clear();
        while self.at < end && self.row.len() < arity(opcode) {
            let operand = self.operand();
            self.row.push(operand);
        }
        let own = self.program.operands.len() as u32;
        self.program.operands.extend_from_slice(&self.row);
        let rest = self.tokens.get(self.at..end.min(self.tokens.len())).unwrap_or(&[]);
        self.program.extra.extend_from_slice(rest);
        self.program.code.push(Instruction {
            opcode,
            saturate: token & 0x2000 != 0,
            non_zero: token & 0x40000 != 0,
            control: token >> 11 & 0x1fff,
            operands: (own, own + self.row.len() as u32),
            extra: (first, self.program.extra.len() as u32),
            offset: offset.filter(|offset| *offset != [0; 3]),
            site,
            length: (end - start) as u32,
        });
        self.at = end;
    }
}

pub fn decode(tokens: &[u32]) -> Program {
    let mut reader = Reader { tokens, at: 0, program: Program::default(), row: Vec::new() };
    while let Some(&token) = tokens.get(reader.at) {
        if token & 0x7ff == op::CUSTOMDATA {
            reader.custom(token);
        } else {
            reader.instruction(token);
        }
    }
    reader.program
}
