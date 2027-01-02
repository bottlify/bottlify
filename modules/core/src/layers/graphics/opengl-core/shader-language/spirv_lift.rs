/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A SPIR-V module's entry point written as GLSL 4.60 (ARB_gl_spirv, OpenGL 4.6 section 7.2.1), which
//! then compiles, links and draws as any other.
//!
//! - Interfaces are by location, not by name: what passes between stages is the member `v` of a block
//!   named by its location and component, a vertex input `_a<location>`, a fragment output
//!   `_f<location>i<index>`, a uniform `_l<location>`, the rest by their bindings (decision A230).
//! - Each result of a function is a variable declared at its top, so a value used past the construct
//!   it was made in is still in scope; an OpPhi is assigned by each predecessor before its branch.
//!   Pointers and images are the expressions they name.
//! - Control flow is the module's structure (section 2.11): a loop is a `while (true)` whose continue
//!   construct runs at its top from the second time on. A break out of a loop from inside a switch
//!   sets the loop's flag and leaves each switch.
//! - What is not taken fails with its reason, the shader's log.
use super::prelude::*;
use super::spirv::{EntryPoint, Function, Instruction, Module};
use super::versions::Stage;
use super::wgsl::number;
use alloc::collections::{BTreeMap, BTreeSet};

/// The opcodes (section 3.32).
const UNDEF: u32 = 1;
const EXT_INST: u32 = 12;
const TYPE_VOID: u32 = 19;
const TYPE_BOOL: u32 = 20;
const TYPE_INT: u32 = 21;
const TYPE_FLOAT: u32 = 22;
const TYPE_VECTOR: u32 = 23;
const TYPE_MATRIX: u32 = 24;
const TYPE_IMAGE: u32 = 25;
const TYPE_SAMPLER: u32 = 26;
const TYPE_SAMPLED_IMAGE: u32 = 27;
const TYPE_ARRAY: u32 = 28;
const TYPE_RUNTIME_ARRAY: u32 = 29;
const TYPE_STRUCT: u32 = 30;
const TYPE_POINTER: u32 = 32;
const TYPE_FUNCTION: u32 = 33;
const CONSTANT_TRUE: u32 = 41;
const CONSTANT_FALSE: u32 = 42;
const CONSTANT: u32 = 43;
const CONSTANT_COMPOSITE: u32 = 44;
const CONSTANT_NULL: u32 = 46;
const SPEC_CONSTANT_TRUE: u32 = 48;
const SPEC_CONSTANT_FALSE: u32 = 49;
const SPEC_CONSTANT: u32 = 50;
const SPEC_CONSTANT_COMPOSITE: u32 = 51;
const SPEC_CONSTANT_OP: u32 = 52;
const FUNCTION_CALL: u32 = 57;
const VARIABLE: u32 = 59;
const LOAD: u32 = 61;
const STORE: u32 = 62;
const COPY_MEMORY: u32 = 63;
const ACCESS_CHAIN: u32 = 65;
const IN_BOUNDS_ACCESS_CHAIN: u32 = 66;
const PTR_ACCESS_CHAIN: u32 = 67;
const ARRAY_LENGTH: u32 = 68;
const VECTOR_EXTRACT_DYNAMIC: u32 = 77;
const VECTOR_INSERT_DYNAMIC: u32 = 78;
const VECTOR_SHUFFLE: u32 = 79;
const COMPOSITE_CONSTRUCT: u32 = 80;
const COMPOSITE_EXTRACT: u32 = 81;
const COMPOSITE_INSERT: u32 = 82;
const COPY_OBJECT: u32 = 83;
const TRANSPOSE: u32 = 84;
const SAMPLED_IMAGE: u32 = 86;
const IMAGE_SAMPLE_IMPLICIT_LOD: u32 = 87;
const IMAGE_SAMPLE_PROJ_IMPLICIT_LOD: u32 = 91;
const IMAGE_SAMPLE_PROJ_DREF_EXPLICIT_LOD: u32 = 94;
const IMAGE_FETCH: u32 = 95;
const IMAGE_GATHER: u32 = 96;
const IMAGE_DREF_GATHER: u32 = 97;
const IMAGE_READ: u32 = 98;
const IMAGE_WRITE: u32 = 99;
const IMAGE: u32 = 100;
const IMAGE_QUERY_SIZE_LOD: u32 = 103;
const IMAGE_QUERY_SIZE: u32 = 104;
const IMAGE_QUERY_LOD: u32 = 105;
const IMAGE_QUERY_LEVELS: u32 = 106;
const IMAGE_QUERY_SAMPLES: u32 = 107;
const CONVERT_F_TO_U: u32 = 109;
const CONVERT_F_TO_S: u32 = 110;
const CONVERT_S_TO_F: u32 = 111;
const CONVERT_U_TO_F: u32 = 112;
const U_CONVERT: u32 = 113;
const S_CONVERT: u32 = 114;
const F_CONVERT: u32 = 115;
const QUANTIZE_TO_F16: u32 = 116;
const BITCAST: u32 = 124;
const S_NEGATE: u32 = 126;
const F_NEGATE: u32 = 127;
const I_ADD: u32 = 128;
const F_ADD: u32 = 129;
const I_SUB: u32 = 130;
const F_SUB: u32 = 131;
const I_MUL: u32 = 132;
const F_MUL: u32 = 133;
const U_DIV: u32 = 134;
const S_DIV: u32 = 135;
const F_DIV: u32 = 136;
const U_MOD: u32 = 137;
const S_REM: u32 = 138;
const S_MOD: u32 = 139;
const F_REM: u32 = 140;
const F_MOD: u32 = 141;
const VECTOR_TIMES_SCALAR: u32 = 142;
const MATRIX_TIMES_MATRIX: u32 = 146;
const OUTER_PRODUCT: u32 = 147;
const DOT: u32 = 148;
const I_ADD_CARRY: u32 = 149;
const I_SUB_BORROW: u32 = 150;
const U_MUL_EXTENDED: u32 = 151;
const S_MUL_EXTENDED: u32 = 152;
const ANY: u32 = 154;
const ALL: u32 = 155;
const IS_NAN: u32 = 156;
const IS_INF: u32 = 157;
const LOGICAL_EQUAL: u32 = 164;
const LOGICAL_NOT_EQUAL: u32 = 165;
const LOGICAL_OR: u32 = 166;
const LOGICAL_AND: u32 = 167;
const LOGICAL_NOT: u32 = 168;
const SELECT: u32 = 169;
const I_EQUAL: u32 = 170;
const I_NOT_EQUAL: u32 = 171;
const U_GREATER_THAN: u32 = 172;
const S_GREATER_THAN: u32 = 173;
const U_GREATER_THAN_EQUAL: u32 = 174;
const S_GREATER_THAN_EQUAL: u32 = 175;
const U_LESS_THAN: u32 = 176;
const S_LESS_THAN: u32 = 177;
const U_LESS_THAN_EQUAL: u32 = 178;
const S_LESS_THAN_EQUAL: u32 = 179;
const F_ORD_EQUAL: u32 = 180;
const F_UNORD_EQUAL: u32 = 181;
const F_ORD_NOT_EQUAL: u32 = 182;
const F_UNORD_NOT_EQUAL: u32 = 183;
const F_ORD_LESS_THAN: u32 = 184;
const F_UNORD_LESS_THAN: u32 = 185;
const F_ORD_GREATER_THAN: u32 = 186;
const F_UNORD_GREATER_THAN: u32 = 187;
const F_ORD_LESS_THAN_EQUAL: u32 = 188;
const F_UNORD_LESS_THAN_EQUAL: u32 = 189;
const F_ORD_GREATER_THAN_EQUAL: u32 = 190;
const F_UNORD_GREATER_THAN_EQUAL: u32 = 191;
const SHIFT_RIGHT_LOGICAL: u32 = 194;
const SHIFT_RIGHT_ARITHMETIC: u32 = 195;
const SHIFT_LEFT_LOGICAL: u32 = 196;
const BITWISE_OR: u32 = 197;
const BITWISE_XOR: u32 = 198;
const BITWISE_AND: u32 = 199;
const NOT: u32 = 200;
const BIT_FIELD_INSERT: u32 = 201;
const BIT_FIELD_S_EXTRACT: u32 = 202;
const BIT_FIELD_U_EXTRACT: u32 = 203;
const BIT_REVERSE: u32 = 204;
const BIT_COUNT: u32 = 205;
const D_PDX: u32 = 207;
const FWIDTH_COARSE: u32 = 215;
const EMIT_VERTEX: u32 = 218;
const END_PRIMITIVE: u32 = 219;
const EMIT_STREAM_VERTEX: u32 = 220;
const END_STREAM_PRIMITIVE: u32 = 221;
const CONTROL_BARRIER: u32 = 224;
const MEMORY_BARRIER: u32 = 225;
const ATOMIC_LOAD: u32 = 227;
const ATOMIC_STORE: u32 = 228;
const ATOMIC_EXCHANGE: u32 = 229;
const ATOMIC_COMPARE_EXCHANGE: u32 = 230;
const ATOMIC_COMPARE_EXCHANGE_WEAK: u32 = 231;
const ATOMIC_I_INCREMENT: u32 = 232;
const ATOMIC_I_DECREMENT: u32 = 233;
const ATOMIC_I_ADD: u32 = 234;
const ATOMIC_I_SUB: u32 = 235;
const ATOMIC_S_MIN: u32 = 236;
const ATOMIC_U_MIN: u32 = 237;
const ATOMIC_S_MAX: u32 = 238;
const ATOMIC_U_MAX: u32 = 239;
const ATOMIC_AND: u32 = 240;
const ATOMIC_OR: u32 = 241;
const ATOMIC_XOR: u32 = 242;
const PHI: u32 = 245;
const LOOP_MERGE: u32 = 246;
const SELECTION_MERGE: u32 = 247;
const BRANCH: u32 = 249;
const BRANCH_CONDITIONAL: u32 = 250;
const SWITCH: u32 = 251;
const KILL: u32 = 252;
const RETURN: u32 = 253;
const RETURN_VALUE: u32 = 254;
const UNREACHABLE: u32 = 255;
const TERMINATE_INVOCATION: u32 = 4416;

/// The storage classes (section 3.7).
const CONSTANT_UNIFORM: u32 = 0;
const INPUT: u32 = 1;
const UNIFORM: u32 = 2;
const OUTPUT: u32 = 3;
const WORKGROUP: u32 = 4;
const PRIVATE: u32 = 6;
const PUSH_CONSTANT: u32 = 9;
const ATOMIC_COUNTER: u32 = 10;
const STORAGE_BUFFER: u32 = 12;

/// The image operands (section 3.14), by their bits.
const LOD: u32 = 1;
const GRAD: u32 = 2;
const CONST_OFFSET: u32 = 3;
const OFFSET: u32 = 4;
const CONST_OFFSETS: u32 = 5;
const SAMPLE: u32 = 6;

/// The image formats (section 3.11), by GLSL's qualifier.
const FORMATS: [&str; 40] = [
    "", "rgba32f", "rgba16f", "r32f", "rgba8", "rgba8_snorm", "rg32f", "rg16f", "r11f_g11f_b10f",
    "r16f", "rgba16", "rgb10_a2", "rg16", "rg8", "r16", "r8", "rgba16_snorm", "rg16_snorm",
    "rg8_snorm", "r16_snorm", "r8_snorm", "rgba32i", "rgba16i", "rgba8i", "r32i", "rg32i", "rg16i",
    "rg8i", "r16i", "r8i", "rgba32ui", "rgba16ui", "rgba8ui", "r32ui", "rgb10_a2ui", "rg32ui",
    "rg16ui", "rg8ui", "r16ui", "r8ui",
];

/// GLSL.std.450's instructions by number: GLSL's names, none for what is written otherwise.
const LIBRARY: [&str; 82] = [
    "", "round", "roundEven", "trunc", "abs", "abs", "sign", "sign", "floor", "ceil", "fract",
    "radians", "degrees", "sin", "cos", "tan", "asin", "acos", "atan", "sinh", "cosh", "tanh",
    "asinh", "acosh", "atanh", "atan", "pow", "exp", "log", "exp2", "log2", "sqrt", "inversesqrt",
    "determinant", "inverse", "", "", "min", "min", "min", "max", "max", "max", "clamp", "clamp",
    "clamp", "mix", "", "step", "smoothstep", "fma", "", "", "ldexp", "packSnorm4x8",
    "packUnorm4x8", "packSnorm2x16", "packUnorm2x16", "packHalf2x16", "packDouble2x32",
    "unpackSnorm2x16", "unpackUnorm2x16", "unpackHalf2x16", "unpackSnorm4x8", "unpackUnorm4x8",
    "unpackDouble2x32", "length", "distance", "cross", "normalize", "faceforward", "reflect",
    "refract", "findLSB", "findMSB", "findMSB", "", "", "", "min", "max", "clamp",
];

/// Memory qualifiers by their decorations, and how a value passes between stages.
const ACCESS: [(u32, &str); 5] = [(23, "coherent "), (21, "volatile "), (19, "restrict "),
    (24, "readonly "), (25, "writeonly ")];
const PASSED: [(u32, &str); 5] = [(14, "flat "), (13, "noperspective "), (16, "centroid "),
    (17, "sample "), (15, "patch ")];

/// What is refused, as the log says it.
type Lifted<T = String> = core::result::Result<T, String>;

macro_rules! refuse {
    ($($message:tt)+) => { return Err(format!($($message)+)) };
}

/// Nested constructs, calls and types past this are refused: each is a level of this stack.
const DEEPEST: u32 = 256;

#[derive(Clone, Copy, Default, PartialEq)]
enum Kind {
    #[default]
    Void,
    Scalar,
    Vector,
    Matrix,
    Array,
    /// An array as long as its buffer.
    Runtime,
    Struct,
    Pointer,
    Image,
    SampledImage,
    Function,
}

#[derive(Default)]
struct Type {
    kind: Kind,
    /// A scalar's, a vector's or a matrix's: bool, int, uint, float or double.
    base: &'static str,
    /// A vector's components, a matrix's rows.
    size: u32,
    cols: u32,
    /// An array's or a vector's element, a matrix's column, what a pointer points to, a sampled
    /// image's image.
    element: u32,
    /// The id of an array's length.
    length: u32,
    members: Vec<u32>,
    storage: u32,
    shape: Shape,
}

/// An OpTypeImage's own words.
#[derive(Clone, Copy, Default)]
struct Shape {
    sampled: u32,
    dim: u32,
    depth: u32,
    arrayed: bool,
    ms: bool,
    usage: u32,
    format: u32,
}

/// How a variable of the stage's interface is reached: whether its first index is a vertex or an
/// invocation, and whether its members are built-ins (gl_PerVertex).
#[derive(Clone, Default)]
struct Reach {
    base: String,
    member: &'static str,
    arrayed: bool,
    builtins: bool,
}

/// Where a block's code stands.
#[derive(Clone, Default)]
struct Flow {
    /// The loop it is in: its header, its merge and its continue target.
    looped: Option<[u32; 3]>,
    in_continue: bool,
    in_switch: bool,
    switch_merge: Option<u32>,
    /// The selection merges writing stops at.
    stops: Vec<u32>,
}

struct Lifter<'a> {
    module: &'a Module,
    entry: &'a EntryPoint,
    stage: Stage,
    given: &'a [(u32, u32)],
    types: BTreeMap<u32, Rc<Type>>,
    /// Each scalar constant's value, specialized.
    constants: BTreeMap<u32, f64>,
    type_of: BTreeMap<u32, u32>,
    /// What an id is in GLSL, a name or an expression.
    code: BTreeMap<u32, String>,
    declarations: Vec<String>,
    layouts: Vec<String>,
    /// The structures blocks are, which are not declared as such.
    blocks: BTreeSet<u32>,
    io: BTreeMap<u32, Reach>,
    work_group: Option<Vec<u32>>,
    /// The blocks written, and how deep it is.
    written: u32,
    depth: u32,
    out: Vec<String>,
}

/// OpEntryPoint's execution model of a stage (section 3.3).
pub fn model_of(stage: Stage) -> u32 {
    match stage {
        Stage::Vertex => 0,
        Stage::TessControl => 1,
        Stage::TessEvaluation => 2,
        Stage::Geometry => 3,
        Stage::Fragment => 4,
        Stage::Compute => 5,
    }
}

/// The entry point as the text of a shader, its specialization constants by number as `given`.
pub fn lift(
    module: &Module, entry: &EntryPoint, stage: Stage, given: &[(u32, u32)],
) -> Lifted {
    const TAKEN: [u32; 34] = [0, 1, 2, 3, 10, 21, 23, 24, 25, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
        37, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 56, 57];
    for one in &module.capabilities {
        if !TAKEN.contains(one) {
            let name = match one {
                4 => "Addresses",
                5 => "Linkage",
                6 => "Kernel",
                8 => "Float16Buffer",
                9 => "Float16",
                11 => "Int64",
                12 => "Int64Atomics",
                22 => "Int16",
                39 => "Int8",
                40 => "InputAttachment",
                41 => "SparseResidency",
                42 => "MinLod",
                55 => "StorageImageReadWithoutFormat",
                4427 => "DrawParameters",
                _ => refuse!("capability {one} is not taken"),
            };
            refuse!("capability {name} is not taken");
        }
    }
    // GL_NUM_SPIR_V_EXTENSIONS is zero.
    if let Some(one) = module.extensions.first() {
        refuse!("the SPIR-V extension {one} is not taken");
    }
    if let Some((id, set)) = module.imports.iter().find(|one| one.1 != "GLSL.std.450") {
        refuse!("the extended instruction set '{set}' (id {id}) is not taken");
    }
    let mut lifter = Lifter {
        module, entry, stage, given,
        types: BTreeMap::new(),
        constants: BTreeMap::new(),
        type_of: BTreeMap::new(),
        code: BTreeMap::new(),
        declarations: Vec::new(),
        layouts: Vec::new(),
        blocks: BTreeSet::new(),
        io: BTreeMap::new(),
        work_group: None,
        written: 0,
        depth: 0,
        out: Vec::new(),
    };
    lifter.whole()
}

fn at(o: &[u32], k: usize) -> Lifted<u32> {
    o.get(k).copied().ok_or_else(|| "an instruction lacks an operand".into())
}

fn component(k: u32) -> Lifted<char> {
    "xyzw".chars().nth(k as usize).ok_or_else(|| format!("a vector has no component {k}"))
}

fn vector_of(base: &str, size: u32) -> String {
    let prefix = match base { "bool" => "b", "int" => "i", "uint" => "u", "double" => "d", _ => "" };
    format!("{prefix}vec{size}")
}

fn literal(value: f64, base: &str) -> String {
    match base {
        "bool" => if value != 0. { "true" } else { "false" }.into(),
        "int" if value == -2147483648. => "int(0x80000000u)".into(),
        "int" => format!("{}", value as i64 as i32),
        "uint" => format!("{}u", value as i64 as u32),
        _ if !value.is_finite() => {
            let bits = if value.is_nan() { "0x7fc00000u" }
                else if value > 0. { "0x7f800000u" } else { "0xff800000u" };
            let text = format!("uintBitsToFloat({bits})");
            if base == "double" { format!("double({text})") } else { text }
        }
        _ => {
            let mut text = if value == 0. && value.is_sign_negative() { "-0.0".into() }
                else { number(value) };
            if !text.contains(['.', 'e']) { text += ".0"; }
            if base == "double" { text += "lf"; }
            text
        }
    }
}

impl<'a> Lifter<'a> {
    /// The functions one reaches, callees first.
    fn reached(
        &mut self, id: u32, seen: &mut BTreeSet<u32>, order: &mut Vec<&'a Function>,
    ) -> Lifted<()> {
        if !seen.insert(id) { return Ok(()); }
        let Some(one) = self.module.functions.iter().rfind(|one| one.id == id) else {
            refuse!("function {id} is called and not defined");
        };
        let all = one.blocks.iter().flat_map(|block| &block.body);
        for call in all.filter(|one| one.op == FUNCTION_CALL) {
            let callee = at(&call.operands, 0)?;
            self.deeper(|own| own.reached(callee, seen, order))?;
        }
        order.push(one);
        Ok(())
    }
}

impl Lifter<'_> {
    fn decoration(&self, id: u32, kind: u32) -> Option<u32> {
        self.module.decorations.get(&(id, kind))?.first().copied()
    }

    fn decorated(&self, id: u32, kind: u32) -> bool {
        self.module.decorations.contains_key(&(id, kind))
    }

    fn member(&self, of: u32, k: usize, kind: u32) -> Option<&Vec<u32>> {
        self.module.members.get(&(of, k as u32, kind))
    }

    fn deeper<T>(&mut self, then: impl FnOnce(&mut Self) -> Lifted<T>) -> Lifted<T> {
        if self.depth >= DEEPEST { refuse!("it is nested deeper than this follows"); }
        self.depth += 1;
        let made = then(self);
        self.depth -= 1;
        made
    }

    fn info(&mut self, id: u32) -> Lifted<Rc<Type>> {
        if let Some(known) = self.types.get(&id) { return Ok(known.clone()); }
        let made = Rc::new(self.deeper(|own| own.type_of_words(id))?);
        self.types.insert(id, made.clone());
        Ok(made)
    }

    fn type_of_words(&mut self, id: u32) -> Lifted<Type> {
        let Some(one) = self.module.globals.get(&id) else { refuse!("type {id} is not declared") };
        let o = &one.operands;
        let plain = |kind| Type { kind, ..Type::default() };
        let scalar = |base| Type { kind: Kind::Scalar, base, ..Type::default() };
        Ok(match one.op {
            TYPE_VOID => plain(Kind::Void),
            TYPE_BOOL => scalar("bool"),
            TYPE_INT if at(o, 0)? != 32 => refuse!("a {}-bit integer is not taken", o[0]),
            TYPE_INT => scalar(if at(o, 1)? != 0 { "int" } else { "uint" }),
            TYPE_FLOAT => match at(o, 0)? {
                32 => scalar("float"),
                64 => scalar("double"),
                bits => refuse!("a {bits}-bit float is not taken"),
            },
            TYPE_VECTOR => {
                let (element, size) = (at(o, 0)?, at(o, 1)?);
                let base = self.info(element)?.base;
                Type { base, size, element, ..plain(Kind::Vector) }
            }
            TYPE_MATRIX => {
                let (element, cols) = (at(o, 0)?, at(o, 1)?);
                let column = self.info(element)?;
                Type { base: column.base, cols, size: column.size, element, ..plain(Kind::Matrix) }
            }
            TYPE_ARRAY => Type { element: at(o, 0)?, length: at(o, 1)?, ..plain(Kind::Array) },
            TYPE_RUNTIME_ARRAY => Type { element: at(o, 0)?, ..plain(Kind::Runtime) },
            TYPE_STRUCT => Type { members: o.clone(), ..plain(Kind::Struct) },
            TYPE_POINTER => Type { storage: at(o, 0)?, element: at(o, 1)?, ..plain(Kind::Pointer) },
            TYPE_IMAGE => Type {
                shape: Shape { sampled: at(o, 0)?, dim: at(o, 1)?, depth: at(o, 2)?,
                    arrayed: at(o, 3)? != 0, ms: at(o, 4)? != 0, usage: at(o, 5)?,
                    format: at(o, 6)? },
                ..plain(Kind::Image)
            },
            TYPE_SAMPLED_IMAGE => Type { element: at(o, 0)?, ..plain(Kind::SampledImage) },
            TYPE_FUNCTION => plain(Kind::Function),
            TYPE_SAMPLER => refuse!("a separate sampler (OpTypeSampler) is not OpenGL's"),
            op => refuse!("type opcode {op} is not taken"),
        })
    }

    fn constant(&self, id: u32) -> Lifted<f64> {
        self.constants.get(&id).copied().ok_or_else(|| format!("id {id} is not a scalar constant"))
    }

    /// Of an id, as an index into what has so many.
    fn index(&self, id: u32) -> Lifted<usize> {
        let value = self.constant(id)?;
        if value != value as usize as f64 { refuse!("an index of {value}"); }
        Ok(value as usize)
    }

    fn of(&self, id: u32) -> Lifted {
        self.code.get(&id).cloned().ok_or_else(|| format!("id {id} is used and was never defined"))
    }

    fn type_id(&self, id: u32) -> Lifted<u32> {
        self.type_of.get(&id).copied().ok_or_else(|| format!("id {id} has no type"))
    }

    fn info_of(&mut self, id: u32) -> Lifted<Rc<Type>> {
        let ty = self.type_id(id)?;
        self.info(ty)
    }

    // The names of types.

    /// The type inside a type's arrays, and the lengths of those.
    fn innermost(&mut self, id: u32) -> Lifted<(u32, String)> {
        let (mut inner, mut dims) = (id, String::new());
        for _ in 0..DEEPEST {
            let ty = self.info(inner)?;
            match ty.kind {
                Kind::Array => dims += &format!("[{}]", self.length_text(ty.length)?),
                Kind::Runtime => dims += "[]",
                _ => return Ok((inner, dims)),
            }
            inner = ty.element;
        }
        refuse!("it is nested deeper than this follows")
    }

    fn length_text(&self, id: u32) -> Lifted {
        match self.module.globals.get(&id) {
            Some(one) if one.op == CONSTANT => Ok(number(self.constant(id)? + 0.)),
            _ => Ok(format!("_k{id}")),
        }
    }

    fn type_name(&mut self, id: u32) -> Lifted {
        let ty = self.info(id)?;
        Ok(match ty.kind {
            Kind::Void => "void".into(),
            Kind::Scalar => ty.base.into(),
            Kind::Vector | Kind::Matrix if ty.base.is_empty() => refuse!("a vector of what is no number"),
            Kind::Vector => vector_of(ty.base, ty.size),
            Kind::Matrix => {
                let prefix = if ty.base == "double" { "d" } else { "" };
                if ty.cols == ty.size { format!("{prefix}mat{}", ty.cols) }
                else { format!("{prefix}mat{}x{}", ty.cols, ty.size) }
            }
            Kind::Array | Kind::Runtime => {
                let (inner, dims) = self.innermost(id)?;
                self.type_name(inner)? + &dims
            }
            Kind::Struct => format!("_S{id}"),
            Kind::SampledImage => self.sampler_name(ty.element, true)?,
            Kind::Image => self.sampler_name(id, false)?,
            Kind::Pointer | Kind::Function => refuse!("a type has no GLSL type"),
        })
    }

    fn sampler_name(&mut self, image: u32, sampled: bool) -> Lifted {
        let shape = self.info(image)?.shape;
        let prefix = match self.info(shape.sampled)?.base { "int" => "i", "uint" => "u", _ => "" };
        let Some(dim) = ["1D", "2D", "3D", "Cube", "2DRect", "Buffer"].get(shape.dim as usize) else {
            refuse!("an image of dimension {} is not OpenGL's", shape.dim);
        };
        Ok(format!("{prefix}{}{dim}{}{}{}", if sampled { "sampler" } else { "image" },
            if shape.ms { "MS" } else { "" }, if shape.arrayed { "Array" } else { "" },
            if sampled && shape.depth == 1 { "Shadow" } else { "" }))
    }

    /// A scalar's or a vector's type with another base.
    fn with_base(&mut self, id: u32, base: &str) -> Lifted {
        let ty = self.info(id)?;
        Ok(if ty.kind == Kind::Vector { vector_of(base, ty.size) } else { base.into() })
    }

    fn zero(&mut self, id: u32) -> Lifted {
        let ty = self.info(id)?;
        Ok(match ty.kind {
            Kind::Scalar => literal(0., ty.base),
            Kind::Vector | Kind::Matrix => {
                format!("{}({})", self.type_name(id)?, literal(0., ty.base))
            }
            Kind::Array => {
                let n = self.index(ty.length)?;
                let one = self.deeper(|own| own.zero(ty.element))?;
                if n * one.len() > 1 << 20 { refuse!("a null array of {n} elements is not taken"); }
                format!("{}({})", self.type_name(id)?, vec![one; n].join(", "))
            }
            Kind::Struct => {
                let each = ty.members.iter().map(|&one| self.deeper(|own| own.zero(one)))
                    .collect::<Lifted<Vec<_>>>()?;
                format!("{}({})", self.type_name(id)?, each.join(", "))
            }
            _ => refuse!("a null of such a type is not taken"),
        })
    }

    /// A type and a name, an array's lengths after the name.
    fn declarator(&mut self, ty: u32, name: &str) -> Lifted {
        let (inner, dims) = self.innermost(ty)?;
        Ok(format!("{} {name}{dims}", self.type_name(inner)?))
    }

    // What the module declares.

    fn member_lines(&mut self, of: u32, offsets: bool) -> Lifted {
        let ty = self.info(of)?;
        let mut lines = Vec::new();
        for (k, &member) in ty.members.iter().enumerate() {
            let mut qualifiers = Vec::new();
            if let Some(one) = self.member(of, k, 35).filter(|_| offsets) {
                qualifiers.push(format!("offset = {}", at(one, 0)?));
            }
            if self.member(of, k, 4).is_some() { qualifiers.push("row_major".into()); }
            if self.member(of, k, 11).is_some() {
                refuse!("a block of built-ins is not a uniform or storage block");
            }
            let words: String = [3, 4, 0, 1, 2].iter().map(|&one| ACCESS[one])
                .filter(|one| self.member(of, k, one.0).is_some()).map(|one| one.1).collect();
            let layout = if qualifiers.is_empty() { String::new() }
                else { format!("layout({}) ", qualifiers.join(", ")) };
            lines.push(format!("    {layout}{words}{};", self.declarator(member, &format!("m{k}"))?));
        }
        Ok(lines.join("\n"))
    }

    fn access(&self, id: u32) -> String {
        ACCESS.iter().filter(|one| self.decorated(id, one.0)).map(|one| one.1).collect()
    }

    fn initializer(&self, one: &Instruction) -> Lifted {
        Ok(match one.operands.get(1) {
            Some(&id) if id != 0 => format!(" = {}", self.constant_text(id)?),
            _ => String::new(),
        })
    }

    fn constant_text(&self, id: u32) -> Lifted {
        self.code.get(&id).cloned()
            .ok_or_else(|| format!("constant {id} is not declared before its use"))
    }

    fn variable(&mut self, one: &Instruction) -> Lifted<()> {
        let id = one.id;
        let pointer = self.info(one.ty)?;
        if pointer.kind != Kind::Pointer { refuse!("a variable {id} that is no pointer"); }
        let ty = pointer.element;
        self.type_of.insert(id, one.ty);
        let binding = self.decoration(id, 33);
        let location = self.decoration(id, 30);
        if self.decoration(id, 34).is_some_and(|set| set != 0) {
            refuse!("a descriptor set other than 0 is not OpenGL's");
        }
        let name = match pointer.storage {
            INPUT | OUTPUT if !self.entry.interface.contains(&id) => {
                // Another stage's in the module.
                format!("_x{id}")
            }
            INPUT | OUTPUT => return self.interface(id, pointer.storage == INPUT, ty, location),
            CONSTANT_UNIFORM => {
                let (inner, _) = self.innermost(ty)?;
                let of = self.info(inner)?;
                let image = of.kind == Kind::Image;
                if image || of.kind == Kind::SampledImage {
                    if image && of.shape.usage != 2 {
                        refuse!("an image to sample with no sampler (a texture apart from its \
                            sampler) is not OpenGL's");
                    }
                    let name = binding.map_or_else(|| format!("_ti{id}"), |one| format!("_t{one}"));
                    let mut qualifiers = Vec::new();
                    qualifiers.extend(binding.map(|one| format!("binding = {one}")));
                    qualifiers.extend(location.map(|one| format!("location = {one}")));
                    let format = if image { FORMATS.get(of.shape.format as usize) } else { None };
                    qualifiers.extend(format.filter(|one| !one.is_empty())
                        .map(|one| String::from(*one)));
                    let layout = if qualifiers.is_empty() { String::new() }
                        else { format!("layout({}) ", qualifiers.join(", ")) };
                    let declared = self.declarator(ty, &name)?;
                    self.declarations.push(format!("{layout}uniform {}{declared};", self.access(id)));
                    name
                } else {
                    let Some(location) = location else {
                        refuse!("a default uniform without a location is not OpenGL SPIR-V's");
                    };
                    let name = format!("_l{location}");
                    let given = self.initializer(one)?;
                    let declared = self.declarator(ty, &name)?;
                    self.declarations
                        .push(format!("layout(location = {location}) uniform {declared}{given};"));
                    name
                }
            }
            UNIFORM | STORAGE_BUFFER => self.block(id, ty, pointer.storage, binding)?,
            ATOMIC_COUNTER => {
                let binding = binding.unwrap_or(0);
                let offset = self.decoration(id, 35).unwrap_or(0);
                let name = format!("_c{binding}o{offset}");
                let (inner, dims) = self.innermost(ty)?;
                self.type_name(inner)?;
                self.declarations.push(format!("layout(binding = {binding}, offset = {offset}) \
                    uniform atomic_uint {name}{dims};"));
                name
            }
            WORKGROUP => {
                let name = format!("_w{id}");
                let declared = self.declarator(ty, &name)?;
                self.declarations.push(format!("shared {declared};"));
                name
            }
            PRIVATE => {
                let name = format!("_p{id}");
                let given = self.initializer(one)?;
                let declared = self.declarator(ty, &name)?;
                self.declarations.push(format!("{declared}{given};"));
                name
            }
            PUSH_CONSTANT => refuse!("push constants are not OpenGL's"),
            storage => refuse!("storage class {storage} is not taken"),
        };
        self.code.insert(id, name);
        Ok(())
    }

    fn block(&mut self, id: u32, ty: u32, storage: u32, binding: Option<u32>) -> Lifted {
        let (of, dims) = self.innermost(ty)?;
        let apart = self.decorated(of, 3);
        let buffer = storage == STORAGE_BUFFER || apart;
        if !apart && !self.decorated(of, 2) { refuse!("a uniform that is not a block"); }
        self.blocks.insert(of);
        // A storage block's strides may be std430's or std140's, a uniform block's std140's alone.
        let packed = buffer && self.places(of, of, false).is_ok();
        if !packed { self.places(of, of, true)?; }
        let named = binding.map_or_else(|| "undefined".into(), |one| format!("{one}"));
        let (block, instance, word) = if buffer { ("_B", "_b", "buffer") }
            else { ("_U", "_u", "uniform") };
        let lines = self.member_lines(of, true)?;
        self.declarations.push(format!("layout({}, binding = {}) {}{word} {block}{named} {{\n\
            {lines}\n}} {instance}{named}{dims};", if packed { "std430" } else { "std140" },
            binding.unwrap_or(0), self.access(id)));
        Ok(format!("{instance}{named}"))
    }

    /// The alignment and the size of a type in a block, refused where a stride or a place the module
    /// gives is not the layout's.
    fn places(&mut self, id: u32, block: u32, std140: bool) -> Lifted<(u64, u64)> {
        let packing = if std140 { "std140" } else { "std430" };
        let least = |n: u64| if std140 { n.max(16) } else { n };
        let ty = self.info(id)?;
        let scalar = if ty.base == "double" { 8 } else { 4 };
        let width = |n: u32, scalar: u64| if n == 2 { 2 * scalar } else { 4 * scalar };
        Ok(match ty.kind {
            Kind::Scalar => (scalar, scalar),
            Kind::Vector => (width(ty.size, scalar), ty.size as u64 * scalar),
            Kind::Matrix => {
                let stride = least(width(ty.size, scalar));
                (stride, stride * ty.cols as u64)
            }
            Kind::Array | Kind::Runtime => {
                let (align, size) = self.deeper(|own| own.places(ty.element, block, std140))?;
                let align = least(align);
                let stride = size.next_multiple_of(align);
                if let Some(given) = self.decoration(id, 6).filter(|&one| one as u64 != stride) {
                    refuse!("an array stride of {given}, where {packing} gives {stride}");
                }
                let count = if ty.kind == Kind::Array { self.constant(ty.length)? as u32 } else { 1 };
                (align, stride.saturating_mul(count as u64).min(1 << 40))
            }
            Kind::Struct => {
                let (mut align, mut end) = (1, 0u64);
                for (k, &member) in ty.members.iter().enumerate() {
                    let (own, size) = self.deeper(|it| it.places(member, block, std140))?;
                    let inner = self.innermost(member)?.0;
                    let of = self.info(inner)?;
                    let given = self.member(id, k, 7).and_then(|one| one.first().copied());
                    if let Some(given) = given.filter(|_| of.kind == Kind::Matrix) {
                        let vectors = if self.member(id, k, 4).is_some() { of.cols } else { of.size };
                        let want = least(width(vectors, if of.base == "double" { 8 } else { 4 }));
                        if given as u64 != want {
                            refuse!("a matrix stride of {given}, where {packing} gives {want}");
                        }
                    }
                    align = align.max(own);
                    let place = end.next_multiple_of(own);
                    let offset = self.member(id, k, 35).and_then(|one| one.first())
                        .map_or(place, |&one| one as u64);
                    if id != block && offset != place {
                        refuse!("a struct in a block whose members lie apart from its {packing} \
                            places");
                    }
                    end = offset + size;
                }
                let align = least(align);
                (align, end.next_multiple_of(align))
            }
            _ => refuse!("a type no block may have"),
        })
    }

    /// Declares one of the stage's inputs or outputs.
    fn interface(
        &mut self, id: u32, input: bool, ty: u32, location: Option<u32>,
    ) -> Lifted<()> {
        let stage = self.stage;
        let patch = self.decorated(id, 15);
        // Of each vertex, or of each invocation.
        let arrayed = !patch && if input {
            matches!(stage, Stage::Geometry | Stage::TessControl | Stage::TessEvaluation)
        } else {
            stage == Stage::TessControl
        };
        if arrayed { self.info(ty)?; }
        if let Some(builtin) = self.decoration(id, 11) {
            let name = self.builtin(builtin, input)?;
            return self.reached_by(id, name.into());
        }
        let whole = self.info(ty)?;
        let is_array = whole.kind == Kind::Array;
        let inner = if arrayed && is_array { whole.element } else { ty };
        let of = self.info(inner)?;
        let way = if input { "in" } else { "out" };
        if of.kind == Kind::Struct && self.member(inner, 0, 11).is_some() {
            let base: String = if arrayed { format!("gl_{way}") } else { String::new() };
            self.code.insert(id, base.clone());
            self.io.insert(id, Reach { base, member: "", arrayed, builtins: true });
            return Ok(());
        }
        let Some(location) = location else {
            refuse!("an {}put with no location", way);
        };
        let component = self.decoration(id, 31).unwrap_or(0);
        let stream = self.decoration(id, 29).filter(|&one| one != 0)
            .map_or_else(String::new, |one| format!(", stream = {one}"));
        let own = if component == 0 { String::new() } else { format!(", component = {component}") };
        let qualifiers = format!("location = {location}{own}{stream}");
        if stage == Stage::Vertex && input {
            let name = format!("_a{location}");
            let declared = self.declarator(ty, &name)?;
            self.declarations.push(format!("layout({qualifiers}) in {declared};"));
            return self.reached_by(id, name);
        }
        if stage == Stage::Fragment && !input {
            let index = self.decoration(id, 32).unwrap_or(0);
            let name = format!("_f{location}i{index}");
            let own = if index == 0 { String::new() } else { format!(", index = {index}") };
            let declared = self.declarator(ty, &name)?;
            self.declarations.push(format!("layout({qualifiers}{own}) out {declared};"));
            return self.reached_by(id, name);
        }
        // Between stages: a block named by the location, the same in both.
        let block = format!("_L{location}c{component}");
        let instance = format!("_{}{location}c{component}", if input { 'i' } else { 'o' });
        let suffix = match (arrayed, is_array && !input) {
            (true, true) => format!("[{}]", self.length_text(whole.length)?),
            (true, false) => "[]".into(),
            _ => String::new(),
        };
        let words: String = PASSED.iter().filter(|one| self.decorated(id, one.0)).map(|one| one.1)
            .collect();
        if of.kind == Kind::Struct && self.decorated(inner, 2) {
            self.blocks.insert(inner);
            let mut members = Vec::new();
            for (k, &member) in of.members.iter().enumerate() {
                let own: String = PASSED.iter().filter(|one| self.member(inner, k, one.0).is_some())
                    .map(|one| one.1).collect();
                members.push(format!("    {own}{};", self.declarator(member, &format!("m{k}"))?));
            }
            self.declarations.push(format!("layout(location = {location}{stream}) {words}{way} \
                {block} {{\n{}\n}} {instance}{suffix};", members.join("\n")));
            self.code.insert(id, instance.clone());
            self.io.insert(id, Reach { base: instance, member: "", arrayed, builtins: false });
            return Ok(());
        }
        if patch {
            let name = format!("_P{location}c{component}");
            let declared = self.declarator(ty, &name)?;
            self.declarations.push(format!("layout({qualifiers}) patch {way} {declared};"));
            return self.reached_by(id, name);
        }
        let declared = self.declarator(inner, "v")?;
        self.declarations.push(format!("layout({qualifiers}) {words}{way} {block} {{ {declared}; }} \
            {instance}{suffix};"));
        self.code.insert(id, if arrayed { instance.clone() } else { format!("{instance}.v") });
        self.io.insert(id, Reach { base: instance, member: ".v", arrayed, builtins: false });
        Ok(())
    }

    fn reached_by(&mut self, id: u32, name: String) -> Lifted<()> {
        self.code.insert(id, name.clone());
        self.io.insert(id, Reach { base: name, ..Reach::default() });
        Ok(())
    }

    fn builtin(&self, builtin: u32, input: bool) -> Lifted<&'static str> {
        Ok(match builtin {
            42 | 43 => refuse!("VertexIndex and InstanceIndex are not OpenGL's"),
            7 if input && self.stage == Stage::Geometry => "gl_PrimitiveIDIn",
            20 if input => "gl_SampleMaskIn",
            0 => "gl_Position",
            1 => "gl_PointSize",
            3 => "gl_ClipDistance",
            4 => "gl_CullDistance",
            5 => "gl_VertexID",
            6 => "gl_InstanceID",
            7 => "gl_PrimitiveID",
            8 => "gl_InvocationID",
            9 => "gl_Layer",
            10 => "gl_ViewportIndex",
            11 => "gl_TessLevelOuter",
            12 => "gl_TessLevelInner",
            13 => "gl_TessCoord",
            14 => "gl_PatchVerticesIn",
            15 => "gl_FragCoord",
            16 => "gl_PointCoord",
            17 => "gl_FrontFacing",
            18 => "gl_SampleID",
            19 => "gl_SamplePosition",
            20 => "gl_SampleMask",
            22 => "gl_FragDepth",
            23 => "gl_HelperInvocation",
            24 => "gl_NumWorkGroups",
            25 => "gl_WorkGroupSize",
            26 => "gl_WorkGroupID",
            27 => "gl_LocalInvocationID",
            28 => "gl_GlobalInvocationID",
            29 => "gl_LocalInvocationIndex",
            4424 => "gl_BaseVertex",
            4425 => "gl_BaseInstance",
            4426 => "gl_DrawID",
            _ => refuse!("built-in {builtin} is not taken"),
        })
    }

    /// The words of a constant, or what it is specialized with.
    fn words(&self, one: &Instruction) -> Vec<u32> {
        let number = self.decoration(one.id, 1).filter(|_| one.op != CONSTANT);
        number.and_then(|number| self.given.iter().rev().find(|given| given.0 == number))
            .map_or_else(|| one.operands.clone(), |given| vec![given.1])
    }

    fn global(&mut self, one: &Instruction, pending: &mut Vec<usize>) -> Lifted<()> {
        let (id, o) = (one.id, &one.operands);
        match one.op {
            CONSTANT | SPEC_CONSTANT => {
                let words = self.words(one);
                let (low, high) = (at(&words, 0)?, words.get(1).copied().unwrap_or(0));
                let base = self.info(one.ty)?.base;
                let value = match base {
                    "float" => f32::from_bits(low) as f64,
                    "double" => f64::from_bits(low as u64 | (high as u64) << 32),
                    "int" => low as i32 as f64,
                    _ => low as f64,
                };
                self.constants.insert(id, value);
                let mut text = literal(value, base);
                if one.op == SPEC_CONSTANT {
                    let ty = self.type_name(one.ty)?;
                    self.declarations.push(format!("const {ty} _k{id} = {text};"));
                    text = format!("_k{id}");
                }
                self.code.insert(id, text);
            }
            CONSTANT_TRUE | CONSTANT_FALSE | SPEC_CONSTANT_TRUE | SPEC_CONSTANT_FALSE => {
                let own = matches!(one.op, CONSTANT_TRUE | SPEC_CONSTANT_TRUE) as u32;
                let specialized = matches!(one.op, SPEC_CONSTANT_TRUE | SPEC_CONSTANT_FALSE);
                let given = self.words(&Instruction { operands: vec![own], ..one.clone() });
                let value = if specialized { (given[0] != 0) as u32 } else { own } as f64;
                let mut text = literal(value, "bool");
                if specialized {
                    self.declarations.push(format!("const bool _k{id} = {text};"));
                    text = format!("_k{id}");
                }
                self.code.insert(id, text);
                self.constants.insert(id, value);
            }
            CONSTANT_COMPOSITE | SPEC_CONSTANT_COMPOSITE => {
                let parts = o.iter().map(|&one| self.constant_text(one)).collect::<Lifted<Vec<_>>>()?;
                let declared = self.declarator(one.ty, &format!("_k{id}"))?;
                let ty = self.type_name(one.ty)?;
                self.declarations.push(format!("const {declared} = {ty}({});", parts.join(", ")));
                self.code.insert(id, format!("_k{id}"));
                if self.decoration(id, 11) == Some(25) {
                    let size = o.iter().map(|&one| Ok(self.constant(one)? as u32));
                    self.work_group = Some(size.collect::<Lifted<_>>()?);
                }
            }
            CONSTANT_NULL => {
                if self.info(one.ty)?.kind == Kind::Scalar { self.constants.insert(id, 0.); }
                let declared = self.declarator(one.ty, &format!("_k{id}"))?;
                let zero = self.zero(one.ty)?;
                self.declarations.push(format!("const {declared} = {zero};"));
                self.code.insert(id, format!("_k{id}"));
            }
            SPEC_CONSTANT_OP => {
                // Written once all else is; its value is known now, for a length or a size.
                pending.push(self.declarations.len());
                self.declarations.push(format!("{id}"));
                self.code.insert(id, format!("_k{id}"));
                let base = self.info(one.ty)?.base;
                if let Some(value) = self.folded(at(o, 0)?, &o[1..], base) {
                    self.constants.insert(id, value);
                }
            }
            VARIABLE => return self.variable(one),
            UNDEF => {
                let zero = self.zero(one.ty)?;
                self.code.insert(id, zero);
            }
            _ => {
                self.info(id)?;
                return Ok(());
            }
        }
        self.type_of.insert(id, one.ty);
        Ok(())
    }

    /// An OpSpecConstantOp's value, of whole numbers or truths it knows.
    fn folded(&self, op: u32, ids: &[u32], base: &str) -> Option<f64> {
        if matches!(op, VECTOR_SHUFFLE | COMPOSITE_EXTRACT | COMPOSITE_INSERT)
            || matches!(base, "float" | "double")
        {
            return None;
        }
        let v = ids.iter().map(|id| self.constants.get(id).copied()).collect::<Option<Vec<_>>>()?;
        let u: Vec<u32> = v.iter().map(|&one| super::fold::to_bits(one)).collect();
        let (a, b) = (*u.first()?, u.get(1).copied());
        let (s, t) = (a as i32, b.map(|one| one as i32));
        let yes = |one: bool| Some(one as u32);
        let made = match op {
            S_NEGATE => a.wrapping_neg(),
            NOT => !a,
            LOGICAL_NOT => (a == 0) as u32,
            U_CONVERT | S_CONVERT => a,
            SELECT => if a != 0 { b? } else { *u.get(2)? },
            _ => {
                let (b, t) = (b?, t?);
                match op {
                    I_ADD => a.wrapping_add(b),
                    I_SUB => a.wrapping_sub(b),
                    I_MUL => a.wrapping_mul(b),
                    U_DIV => a.checked_div(b)?,
                    U_MOD => a.checked_rem(b)?,
                    S_DIV | S_REM | S_MOD if t == 0 => return None,
                    S_DIV => s.wrapping_div(t) as u32,
                    S_REM => s.wrapping_rem(t) as u32,
                    S_MOD => {
                        let r = s.wrapping_rem(t);
                        (if r != 0 && (r < 0) != (t < 0) { r + t } else { r }) as u32
                    }
                    SHIFT_LEFT_LOGICAL => a << (b & 31),
                    SHIFT_RIGHT_LOGICAL => a >> (b & 31),
                    SHIFT_RIGHT_ARITHMETIC => (s >> (b & 31)) as u32,
                    BITWISE_OR => a | b,
                    BITWISE_XOR => a ^ b,
                    BITWISE_AND => a & b,
                    LOGICAL_OR => yes(a != 0 || b != 0)?,
                    LOGICAL_AND => yes(a != 0 && b != 0)?,
                    LOGICAL_EQUAL => yes((a == 0) == (b == 0))?,
                    LOGICAL_NOT_EQUAL => yes((a == 0) != (b == 0))?,
                    I_EQUAL => yes(a == b)?,
                    I_NOT_EQUAL => yes(a != b)?,
                    U_LESS_THAN => yes(a < b)?,
                    S_LESS_THAN => yes(s < t)?,
                    U_GREATER_THAN => yes(a > b)?,
                    S_GREATER_THAN => yes(s > t)?,
                    U_LESS_THAN_EQUAL => yes(a <= b)?,
                    S_LESS_THAN_EQUAL => yes(s <= t)?,
                    U_GREATER_THAN_EQUAL => yes(a >= b)?,
                    S_GREATER_THAN_EQUAL => yes(s >= t)?,
                    _ => return None,
                }
            }
        };
        Some(match base {
            "bool" => (made != 0) as u32 as f64,
            "int" => made as i32 as f64,
            _ => made as f64,
        })
    }

    /// The stage's layout lines, by the entry point's modes.
    fn modes(&mut self) -> Lifted<()> {
        let (mut inputs, mut outputs): (Vec<String>, Vec<String>) = (Vec::new(), Vec::new());
        let (mut centre, mut upper) = (false, false);
        for (_, mode, operands) in self.module.modes.iter().filter(|one| one.0 == self.entry.id) {
            let word = match mode {
                1 => "equal_spacing",
                2 => "fractional_even_spacing",
                3 => "fractional_odd_spacing",
                4 => "cw",
                5 => "ccw",
                10 => "point_mode",
                19 => "points",
                20 => "lines",
                21 => "lines_adjacency",
                22 => "triangles",
                23 => "triangles_adjacency",
                24 => "quads",
                25 => "isolines",
                _ => "",
            };
            if !word.is_empty() {
                inputs.push(word.into());
                continue;
            }
            let mut line = |text: &str| self.layouts.push(format!("layout({text};"));
            match mode {
                0 => inputs.push(format!("invocations = {}", at(operands, 0)?)),
                6 if !centre => {
                    centre = true;
                    line("pixel_center_integer) in vec4 gl_FragCoord");
                }
                7 if !upper => {
                    upper = true;
                    line("origin_upper_left) in vec4 gl_FragCoord");
                }
                6..=8 | 12 | 16 => (),
                9 => line("early_fragment_tests) in"),
                11 => refuse!("transform feedback the shader declares (the Xfb execution mode) is not \
                    taken: name the outputs with glTransformFeedbackVaryings"),
                14 => line("depth_greater) out float gl_FragDepth"),
                15 => line("depth_less) out float gl_FragDepth"),
                17 => if self.work_group.is_none() { self.work_group = Some(operands.clone()); },
                26 => outputs.push(format!("{} = {}", if self.stage == Stage::TessControl {
                    "vertices"
                } else {
                    "max_vertices"
                }, at(operands, 0)?)),
                27 => outputs.push("points".into()),
                28 => outputs.push("line_strip".into()),
                29 => outputs.push("triangle_strip".into()),
                _ => refuse!("execution mode {mode} is not taken"),
            }
        }
        if centre && upper {
            self.layouts.retain(|one| !one.starts_with("layout(origin_upper_left)"));
            for one in self.layouts.iter_mut().filter(|one| one.contains("pixel_center_integer")) {
                *one = one.replacen("pixel", "origin_upper_left, pixel", 1);
            }
        }
        if self.stage == Stage::Compute {
            let size = self.work_group.take().unwrap_or_default();
            let of = |k: usize| size.get(k).copied().unwrap_or(1);
            self.layouts.push(format!("layout(local_size_x = {}, local_size_y = {}, \
                local_size_z = {}) in;", of(0), of(1), of(2)));
        }
        // A tessellation control shader's primitive modes are its evaluation shader's.
        if !inputs.is_empty() && self.stage != Stage::TessControl {
            self.layouts.push(format!("layout({}) in;", inputs.join(", ")));
        }
        if !outputs.is_empty() {
            self.layouts.push(format!("layout({}) out;", outputs.join(", ")));
        }
        Ok(())
    }

    fn whole(&mut self) -> Lifted {
        let module = self.module;
        let mut pending = Vec::new();
        for id in &module.order {
            self.global(&module.globals[id], &mut pending)?;
        }
        let mut structs = Vec::new();
        for id in &module.order {
            let of = module.globals[id].op == TYPE_STRUCT && !self.blocks.contains(id);
            if of && self.member(*id, 0, 11).is_none() {
                structs.push(format!("struct _S{id} {{\n{}\n}};", self.member_lines(*id, false)?));
            }
        }
        self.modes()?;
        for place in pending {
            let id: u32 = self.declarations[place].parse().unwrap_or(0);
            let one = &module.globals[&id];
            let inner = Instruction { op: at(&one.operands, 0)?, ty: one.ty, id,
                operands: one.operands[1..].to_vec() };
            let Some(text) = self.value(&inner)? else {
                refuse!("OpSpecConstantOp of opcode {} is not taken", inner.op);
            };
            let declared = self.declarator(one.ty, &format!("_k{id}"))?;
            self.declarations[place] = format!("const {declared} = {text};");
        }
        let (mut order, mut seen) = (Vec::new(), BTreeSet::new());
        self.reached(self.entry.id, &mut seen, &mut order)?;
        let (mut texts, mut prototypes) = (Vec::new(), Vec::new());
        for one in order {
            let (prototype, text) = self.function(one)?;
            texts.push(text);
            if one.id != self.entry.id { prototypes.push(format!("{prototype};")); }
        }
        let mut lines = vec![String::from("#version 460")];
        for one in [&mut self.layouts, &mut structs, &mut self.declarations, &mut prototypes] {
            lines.append(one);
        }
        Ok(format!("{}\n\n{}\n", lines.join("\n"), texts.join("\n\n")))
    }

    // Expressions.

    /// An operand as a base of its own shape: an integer's signedness may differ from what the
    /// instruction takes it as.
    fn cast(&mut self, id: u32, base: &str) -> Lifted {
        let text = self.of(id)?;
        if self.info_of(id)?.base == base { return Ok(text); }
        if base.is_empty() { refuse!("an operand of no number"); }
        let ty = self.type_id(id)?;
        Ok(format!("{}({text})", self.with_base(ty, base)?))
    }

    /// An expression of a base as the instruction's own type.
    fn result(&mut self, text: String, from: &str, ty: u32) -> Lifted {
        let to = self.info(ty)?;
        if to.base == from || to.kind == Kind::Struct { return Ok(text); }
        Ok(format!("{}({text})", self.type_name(ty)?))
    }

    /// An operator over two operands of a base, the result's where there is none.
    fn binary(&mut self, one: &Instruction, op: &str, base: &'static str) -> Lifted {
        let base = if base.is_empty() { self.info(one.ty)?.base } else { base };
        let a = self.cast(at(&one.operands, 0)?, base)?;
        let b = self.cast(at(&one.operands, 1)?, base)?;
        self.result(format!("({a} {op} {b})"), base, one.ty)
    }

    /// A comparison, by GLSL's function of vectors.
    fn compare(
        &mut self, one: &Instruction, op: &str, name: &str, base: &'static str,
    ) -> Lifted {
        let (a, b) = (at(&one.operands, 0)?, at(&one.operands, 1)?);
        let of = self.info_of(a)?;
        let base = if base.is_empty() { of.base } else { base };
        let (a, b) = (self.cast(a, base)?, self.cast(b, base)?);
        Ok(if of.kind == Kind::Vector { format!("{name}({a}, {b})") } else { format!("({a} {op} {b})") })
    }

    /// Of an unordered comparison: the ordered opposite's negation.
    fn neither(&mut self, one: &Instruction, op: &str, name: &str) -> Lifted {
        let text = self.compare(one, op, name, "")?;
        let vector = self.info_of(at(&one.operands, 0)?)?.kind == Kind::Vector;
        Ok(if vector { format!("not({text})") } else { format!("(!{text})") })
    }

    /// Of a vector of truths GLSL has no operator.
    fn logical(&mut self, one: &Instruction, op: &str) -> Lifted {
        let (a, b) = (at(&one.operands, 0)?, at(&one.operands, 1)?);
        let ty = self.info_of(a)?;
        let (a, b) = (self.of(a)?, self.of(b)?);
        if ty.kind != Kind::Vector { return Ok(format!("({a} {op} {b})")); }
        let n = ty.size;
        Ok(format!("bvec{n}(uvec{n}({a}) {} uvec{n}({b}))", &op[1..]))
    }

    /// A composite's part by indices written out.
    fn extract(&mut self, text: String, ty: u32, indices: &[u32]) -> Lifted {
        let (mut text, mut ty) = (text, ty);
        for &index in indices {
            let of = self.info(ty)?;
            if of.kind == Kind::Struct {
                text += &format!(".m{index}");
                ty = at(&of.members, index as usize)?;
            } else {
                text += &format!("[{index}]");
                ty = of.part();
            }
        }
        Ok(text)
    }

    /// An instruction's value, None for one that is not a value alone.
    fn value(&mut self, one: &Instruction) -> Lifted<Option<String>> {
        let (o, ty) = (&one.operands, one.ty);
        // GLSL's function of the first operands.
        let call = |own: &Self, name: &str, n: usize| {
            at(o, n - 1)?;
            let all = o[..n].iter().map(|&id| own.of(id)).collect::<Lifted<Vec<_>>>()?;
            Ok::<_, String>(format!("{name}({})", all.join(", ")))
        };
        let pair = |own: &Self, op: &str| {
            Ok::<_, String>(format!("({} {op} {})", own.of(at(o, 0)?)?, own.of(at(o, 1)?)?))
        };
        Ok(Some(match one.op {
            COPY_OBJECT => self.of(at(o, 0)?)?,
            S_NEGATE => {
                let text = self.cast(at(o, 0)?, "int")?;
                self.result(format!("(-{text})"), "int", ty)?
            }
            F_NEGATE => format!("(-{})", self.of(at(o, 0)?)?),
            NOT => {
                let (text, base) = (self.of(at(o, 0)?)?, self.info_of(o[0])?.base);
                self.result(format!("(~{text})"), base, ty)?
            }
            I_ADD => self.binary(one, "+", "")?,
            I_SUB => self.binary(one, "-", "")?,
            I_MUL => self.binary(one, "*", "")?,
            U_DIV => self.binary(one, "/", "uint")?,
            S_DIV => self.binary(one, "/", "int")?,
            U_MOD => self.binary(one, "%", "uint")?,
            S_REM => self.binary(one, "%", "int")?,
            S_MOD => {
                // The sign of the divisor's (section 3.32.13), from the remainder.
                let (a, b) = (self.cast(at(o, 0)?, "int")?, self.cast(at(o, 1)?, "int")?);
                let r = format!("({a} - {b} * ({a} / {b}))");
                let of = self.info_of(o[0])?;
                let text = if of.kind == Kind::Vector {
                    let iv = format!("ivec{}", of.size);
                    format!("({r} + {iv}(notEqual({r}, {iv}(0))) * {iv}(notEqual(lessThan({r}, \
                        {iv}(0)), lessThan({b}, {iv}(0)))) * {b})")
                } else {
                    format!("(({r} != 0 && (({r} < 0) != ({b} < 0))) ? {r} + {b} : {r})")
                };
                self.result(text, "int", ty)?
            }
            F_ADD => pair(self, "+")?,
            F_SUB => pair(self, "-")?,
            F_MUL if self.info_of(at(o, 0)?)?.kind == Kind::Matrix => call(self, "matrixCompMult", 2)?,
            F_MUL | VECTOR_TIMES_SCALAR..=MATRIX_TIMES_MATRIX => pair(self, "*")?,
            F_DIV => pair(self, "/")?,
            F_MOD => call(self, "mod", 2)?,
            F_REM => {
                let (a, b) = (self.of(at(o, 0)?)?, self.of(at(o, 1)?)?);
                format!("({a} - {b} * trunc({a} / {b}))")
            }
            OUTER_PRODUCT => call(self, "outerProduct", 2)?,
            DOT => call(self, "dot", 2)?,
            TRANSPOSE => call(self, "transpose", 1)?,
            SHIFT_LEFT_LOGICAL => {
                let base = self.info_of(at(o, 0)?)?.base;
                let text = pair(self, "<<")?;
                self.result(text, base, ty)?
            }
            SHIFT_RIGHT_LOGICAL | SHIFT_RIGHT_ARITHMETIC => {
                let base = if one.op == SHIFT_RIGHT_LOGICAL { "uint" } else { "int" };
                let text = format!("({} >> {})", self.cast(at(o, 0)?, base)?, self.of(at(o, 1)?)?);
                self.result(text, base, ty)?
            }
            BITWISE_OR => self.binary(one, "|", "")?,
            BITWISE_XOR => self.binary(one, "^", "")?,
            BITWISE_AND => self.binary(one, "&", "")?,
            BIT_FIELD_INSERT => {
                let base = self.info_of(at(o, 0)?)?.base;
                format!("bitfieldInsert({}, {}, {}, {})", self.of(o[0])?, self.cast(at(o, 1)?, base)?,
                    self.cast(at(o, 2)?, "int")?, self.cast(at(o, 3)?, "int")?)
            }
            BIT_FIELD_S_EXTRACT | BIT_FIELD_U_EXTRACT => {
                let base = if one.op == BIT_FIELD_U_EXTRACT { "uint" } else { "int" };
                let text = format!("bitfieldExtract({}, {}, {})", self.cast(at(o, 0)?, base)?,
                    self.cast(at(o, 1)?, "int")?, self.cast(at(o, 2)?, "int")?);
                self.result(text, base, ty)?
            }
            BIT_REVERSE => call(self, "bitfieldReverse", 1)?,
            BIT_COUNT => {
                let text = call(self, "bitCount", 1)?;
                self.result(text, "int", ty)?
            }
            CONVERT_F_TO_U | CONVERT_F_TO_S | F_CONVERT => {
                let to = self.type_name(ty)?;
                format!("{to}({})", self.of(at(o, 0)?)?)
            }
            CONVERT_S_TO_F | S_CONVERT | CONVERT_U_TO_F | U_CONVERT => {
                let base = if matches!(one.op, CONVERT_S_TO_F | S_CONVERT) { "int" } else { "uint" };
                let to = self.type_name(ty)?;
                format!("{to}({})", self.cast(at(o, 0)?, base)?)
            }
            QUANTIZE_TO_F16 => {
                let (of, x) = (self.info_of(at(o, 0)?)?, self.of(o[0])?);
                let half = |x: &str| format!("unpackHalf2x16(packHalf2x16(vec2({x}))).x");
                match (of.kind, of.size) {
                    (Kind::Vector, 2) => format!("unpackHalf2x16(packHalf2x16({x}))"),
                    (Kind::Vector, n @ 3..=4) => {
                        let lanes: Vec<_> = (0..n).map(|k| half(&format!("{x}[{k}]"))).collect();
                        format!("{}({})", self.type_name(ty)?, lanes.join(", "))
                    }
                    _ => half(&x),
                }
            }
            BITCAST => self.bitcast(at(o, 0)?, ty)?,
            ANY => call(self, "any", 1)?,
            ALL => call(self, "all", 1)?,
            IS_NAN => call(self, "isnan", 1)?,
            IS_INF => call(self, "isinf", 1)?,
            LOGICAL_EQUAL | I_EQUAL | F_ORD_EQUAL => self.compare(one, "==", "equal", "")?,
            LOGICAL_NOT_EQUAL | I_NOT_EQUAL | F_UNORD_NOT_EQUAL => {
                self.compare(one, "!=", "notEqual", "")?
            }
            LOGICAL_OR => self.logical(one, "||")?,
            LOGICAL_AND => self.logical(one, "&&")?,
            LOGICAL_NOT if self.info_of(at(o, 0)?)?.kind == Kind::Vector => call(self, "not", 1)?,
            LOGICAL_NOT => format!("(!{})", self.of(at(o, 0)?)?),
            SELECT => {
                let (c, a, b) = (self.of(at(o, 0)?)?, self.of(at(o, 1)?)?, self.of(at(o, 2)?)?);
                if self.info_of(o[0])?.kind == Kind::Vector { format!("mix({b}, {a}, {c})") }
                else { format!("({c} ? {a} : {b})") }
            }
            U_GREATER_THAN => self.compare(one, ">", "greaterThan", "uint")?,
            S_GREATER_THAN => self.compare(one, ">", "greaterThan", "int")?,
            U_GREATER_THAN_EQUAL => self.compare(one, ">=", "greaterThanEqual", "uint")?,
            S_GREATER_THAN_EQUAL => self.compare(one, ">=", "greaterThanEqual", "int")?,
            U_LESS_THAN => self.compare(one, "<", "lessThan", "uint")?,
            S_LESS_THAN => self.compare(one, "<", "lessThan", "int")?,
            U_LESS_THAN_EQUAL => self.compare(one, "<=", "lessThanEqual", "uint")?,
            S_LESS_THAN_EQUAL => self.compare(one, "<=", "lessThanEqual", "int")?,
            F_ORD_LESS_THAN => self.compare(one, "<", "lessThan", "")?,
            F_ORD_GREATER_THAN => self.compare(one, ">", "greaterThan", "")?,
            F_ORD_LESS_THAN_EQUAL => self.compare(one, "<=", "lessThanEqual", "")?,
            F_ORD_GREATER_THAN_EQUAL => self.compare(one, ">=", "greaterThanEqual", "")?,
            F_UNORD_LESS_THAN => self.neither(one, ">=", "greaterThanEqual")?,
            F_UNORD_GREATER_THAN => self.neither(one, "<=", "lessThanEqual")?,
            F_UNORD_LESS_THAN_EQUAL => self.neither(one, ">", "greaterThan")?,
            F_UNORD_GREATER_THAN_EQUAL => self.neither(one, "<", "lessThan")?,
            F_UNORD_EQUAL | F_ORD_NOT_EQUAL => {
                let (a, b) = (self.of(at(o, 0)?)?, self.of(at(o, 1)?)?);
                let (of, equal) = (self.info_of(o[0])?, one.op == F_UNORD_EQUAL);
                let n = of.size;
                match (of.kind == Kind::Vector, equal) {
                    (true, true) => format!("bvec{n}(uvec{n}(equal({a}, {b})) | uvec{n}(isnan({a})) \
                        | uvec{n}(isnan({b})))"),
                    (true, false) => format!("bvec{n}(uvec{n}(notEqual({a}, {b})) & \
                        uvec{n}(not(isnan({a}))) & uvec{n}(not(isnan({b}))))"),
                    (false, true) => format!("({a} == {b} || isnan({a}) || isnan({b}))"),
                    _ => format!("({a} != {b} && !isnan({a}) && !isnan({b}))"),
                }
            }
            VECTOR_SHUFFLE => self.shuffle(one)?,
            COMPOSITE_CONSTRUCT => {
                let to = self.type_name(ty)?;
                let all = o.iter().map(|&id| self.of(id)).collect::<Lifted<Vec<_>>>()?;
                format!("{to}({})", all.join(", "))
            }
            COMPOSITE_EXTRACT => {
                let (text, of) = (self.of(at(o, 0)?)?, self.type_id(o[0])?);
                self.extract(text, of, &o[1..])?
            }
            VECTOR_EXTRACT_DYNAMIC => format!("{}[{}]", self.of(at(o, 0)?)?, self.of(at(o, 1)?)?),
            _ => return Ok(None),
        }))
    }

    fn shuffle(&mut self, one: &Instruction) -> Lifted {
        const NONE: u32 = u32::MAX;
        let (a, b) = (at(&one.operands, 0)?, at(&one.operands, 1)?);
        let (of, lanes) = (self.info_of(a)?, &one.operands[2..]);
        if of.kind != Kind::Vector { refuse!("a shuffle of what is no vector"); }
        let n = of.size;
        let picked = |from: u32, less: u32| {
            let lanes = lanes.iter().map(|lane| component(lane - less)).collect::<Lifted<String>>()?;
            Ok(format!("{}.{lanes}", self.of(from)?))
        };
        if lanes.iter().all(|&lane| lane < n) { return picked(a, 0); }
        if lanes.iter().all(|&lane| lane >= n && lane != NONE) { return picked(b, n); }
        let (a, b) = (self.of(a)?, self.of(b)?);
        let element = self.info(one.ty)?.element;
        let zero = literal(0., self.info(element)?.base);
        let each = lanes.iter().map(|&lane| Ok(match lane {
            NONE => zero.clone(),
            _ if lane < n => format!("{a}.{}", component(lane)?),
            _ => format!("{b}.{}", component(lane - n)?),
        })).collect::<Lifted<Vec<_>>>()?;
        Ok(format!("{}({})", self.type_name(one.ty)?, each.join(", ")))
    }

    /// Between the bases of one width (section 3.32.11).
    fn bitcast(&mut self, operand: u32, ty: u32) -> Lifted {
        let (x, of, to) = (self.of(operand)?, self.info_of(operand)?, self.info(ty)?);
        let size = |one: &Type| if one.kind == Kind::Vector { one.size } else { 1 };
        Ok(match (of.base, to.base) {
            (a, b) if a == b => x,
            (from, "double") if size(&to) == 1 && size(&of) == 2 => {
                if from == "uint" { format!("packDouble2x32({x})") }
                else { format!("packDouble2x32(uvec2({x}))") }
            }
            ("double", "uint") if size(&of) == 1 => format!("unpackDouble2x32({x})"),
            ("double", _) if size(&of) == 1 => {
                format!("{}(unpackDouble2x32({x}))", self.type_name(ty)?)
            }
            ("double", _) | (_, "double") => {
                refuse!("a bitcast of doubles of more than one component is not taken")
            }
            ("float", "int") => format!("floatBitsToInt({x})"),
            ("float", _) => format!("floatBitsToUint({x})"),
            ("int", "float") => format!("intBitsToFloat({x})"),
            (_, "float") => format!("uintBitsToFloat({x})"),
            _ => format!("{}({x})", self.type_name(ty)?),
        })
    }

    // Functions.

    fn function(&mut self, of: &Function) -> Lifted<(String, String)> {
        let mut params = Vec::new();
        for one in &of.params {
            self.type_of.insert(one.id, one.ty);
            let name = format!("_a{}", one.id);
            let ty = self.info(one.ty)?;
            self.code.insert(one.id, name.clone());
            params.push(if ty.kind == Kind::Pointer {
                format!("inout {}", self.declarator(ty.element, &name)?)
            } else {
                format!("in {}", self.declarator(one.ty, &name)?)
            });
        }
        let name = if of.id == self.entry.id { "main".into() } else { format!("_f{}", of.id) };
        let prototype = format!("{} {name}({})", self.type_name(of.ty)?, params.join(", "));
        self.out = self.hoisted(of)?;
        let Some(first) = of.blocks.first() else { refuse!("function {} has no block", of.id) };
        self.write(of, first.label, &Flow::default(), "    ")?;
        let text = format!("{prototype} {{\n{}\n}}", self.out.join("\n"));
        Ok((prototype, text))
    }

    /// What a function declares at its top: each value a variable, the second names of phis that may
    /// read each other, and each loop's two flags.
    fn hoisted(&mut self, of: &Function) -> Lifted<Vec<String>> {
        let mut lines = Vec::new();
        for one in of.blocks.iter().flat_map(|block| &block.body).filter(|one| one.id != 0) {
            self.type_of.insert(one.id, one.ty);
            let ty = self.info(one.ty)?;
            if one.op == VARIABLE {
                if ty.kind != Kind::Pointer { refuse!("a variable {} that is no pointer", one.id); }
                let name = format!("_v{}", one.id);
                self.code.insert(one.id, name.clone());
                let given = match one.operands.get(1) {
                    Some(&id) if id != 0 => format!(" = {}", self.of(id)?),
                    _ => String::new(),
                };
                lines.push(format!("    {}{given};", self.declarator(ty.element, &name)?));
            } else if !matches!(ty.kind, Kind::Pointer | Kind::Image | Kind::SampledImage | Kind::Void) {
                let name = format!("_r{}", one.id);
                self.code.insert(one.id, name.clone());
                lines.push(format!("    {};", self.declarator(one.ty, &name)?));
            }
        }
        for block in &of.blocks {
            let phis = || block.body.iter().filter(|one| one.op == PHI);
            if phis().count() > 1 {
                for one in phis() {
                    lines.push(format!("    {};", self.declarator(one.ty, &format!("_q{}", one.id))?));
                }
            }
            if block.body.iter().any(|one| one.op == LOOP_MERGE) {
                lines.push(format!("    bool _l{};", block.label));
                lines.push(format!("    bool _x{};", block.label));
            }
        }
        Ok(lines)
    }

    fn line(&mut self, pad: &str, text: &str) {
        self.out.push(format!("{pad}{text}"));
    }

    /// The phi copies of a branch. Where there are several each is read before any is written.
    fn copies(&mut self, of: &Function, target: u32, from: u32, pad: &str) -> Lifted<()> {
        let Some(block) = of.blocks.iter().rfind(|one| one.label == target) else { return Ok(()) };
        let mut values = Vec::new();
        for phi in block.body.iter().filter(|one| one.op == PHI) {
            let Some(pair) = phi.operands.chunks_exact(2).find(|pair| pair[1] == from) else {
                refuse!("phi {} has no value from block {from}", phi.id);
            };
            values.push((phi.id, self.of(pair[0])?));
        }
        let several = values.len() > 1;
        for (id, value) in &values {
            self.line(pad, &format!("_{}{id} = {value};", if several { 'q' } else { 'r' }));
        }
        for (id, _) in values.iter().filter(|_| several) {
            self.line(pad, &format!("_r{id} = _q{id};"));
        }
        Ok(())
    }

    /// What a branch is where it stands: a jump, written, or the block that comes next.
    fn jump(&mut self, target: u32, flow: &Flow, pad: &str) -> Option<u32> {
        if let Some([header, merge, next]) = flow.looped {
            if target == header {
                if !flow.in_continue { self.line(pad, "continue;"); }
                return None;
            }
            if target == next {
                self.line(pad, "continue;");
                return None;
            }
            if target == merge {
                if flow.in_switch { self.line(pad, &format!("_x{header} = true;")); }
                self.line(pad, "break;");
                return None;
            }
        }
        if flow.switch_merge == Some(target) {
            self.line(pad, "break;");
            return None;
        }
        (!flow.stops.contains(&target)).then_some(target)
    }

    fn branch(
        &mut self, of: &Function, target: u32, from: u32, flow: &Flow, pad: &str,
    ) -> Lifted<()> {
        self.copies(of, target, from, pad)?;
        match self.jump(target, flow, pad) {
            Some(next) => self.deeper(|own| own.write(of, next, flow, pad)),
            None => Ok(()),
        }
    }

    /// A block's code and what follows it in its construct.
    fn write(&mut self, of: &Function, label: u32, flow: &Flow, pad: &str) -> Lifted<()> {
        let mut label = label;
        loop {
            self.written += 1;
            if self.written > 65536 {
                refuse!("control flow this does not follow (not structured as SPIR-V says)");
            }
            let Some(block) = of.blocks.iter().rfind(|one| one.label == label) else {
                refuse!("block {label} is not the function's");
            };
            let Some((last, rest)) = block.body.split_last() else {
                refuse!("block {label} has no terminator");
            };
            let merge = rest.last().filter(|one| matches!(one.op, LOOP_MERGE | SELECTION_MERGE));
            let header = flow.looped.is_some_and(|one| one[0] == label);
            let next = match merge {
                Some(merge) if merge.op == LOOP_MERGE && !header => {
                    let (after, next) = (at(&merge.operands, 0)?, at(&merge.operands, 1)?);
                    self.looped(of, label, [label, after, next], flow, pad)?;
                    self.jump(after, flow, pad)
                }
                _ => {
                    let merged = merge.map_or(&[][..], core::slice::from_ref);
                    for one in &rest[..rest.len() - merged.len()] {
                        if one.op != PHI { self.statement(one, pad)?; }
                    }
                    let selection = merge.filter(|one| one.op == SELECTION_MERGE)
                        .map(|one| at(&one.operands, 0)).transpose()?;
                    self.terminated(of, label, last, selection, flow, pad)?
                }
            };
            match next {
                Some(next) => label = next,
                None => return Ok(()),
            }
        }
    }

    fn looped(
        &mut self, of: &Function, label: u32, whole: [u32; 3], flow: &Flow, pad: &str,
    ) -> Lifted<()> {
        let inner = format!("{pad}    ");
        self.line(pad, &format!("_l{label} = false;"));
        self.line(pad, &format!("_x{label} = false;"));
        self.line(pad, "while (true) {");
        let own = Flow { looped: Some(whole), stops: flow.stops.clone(), ..Flow::default() };
        if whole[2] != label {
            self.line(&inner, &format!("if (_l{label}) {{"));
            let again = Flow { in_continue: true, ..own.clone() };
            self.deeper(|it| it.write(of, whole[2], &again, &format!("{inner}    ")))?;
            self.line(&inner, "}");
        }
        self.line(&inner, &format!("_l{label} = true;"));
        self.deeper(|it| it.write(of, label, &own, &inner))?;
        self.line(pad, "}");
        Ok(())
    }

    /// A block's last instruction, and the block after the construct it ends.
    fn terminated(
        &mut self, of: &Function, label: u32, last: &Instruction, selection: Option<u32>,
        flow: &Flow, pad: &str,
    ) -> Lifted<Option<u32>> {
        let t = &last.operands;
        match last.op {
            BRANCH => {
                let target = at(t, 0)?;
                self.copies(of, target, label, pad)?;
                return Ok(self.jump(target, flow, pad));
            }
            BRANCH_CONDITIONAL => {
                let inner = format!("{pad}    ");
                let mut arm = flow.clone();
                arm.stops.extend(selection);
                let condition = self.of(at(t, 0)?)?;
                self.line(pad, &format!("if ({condition}) {{"));
                self.branch(of, at(t, 1)?, label, &arm, &inner)?;
                self.line(pad, "} else {");
                self.branch(of, at(t, 2)?, label, &arm, &inner)?;
                self.line(pad, "}");
                return Ok(selection.and_then(|after| self.jump(after, flow, pad)));
            }
            SWITCH => {
                let Some(after) = selection else { refuse!("a switch with no selection merge") };
                self.switch(of, label, t, after, flow, pad)?;
                return Ok(self.jump(after, flow, pad));
            }
            RETURN => self.line(pad, "return;"),
            RETURN_VALUE => {
                let text = self.of(at(t, 0)?)?;
                self.line(pad, &format!("return {text};"));
            }
            KILL | TERMINATE_INVOCATION => self.line(pad, "discard;"),
            UNREACHABLE => (),
            op => refuse!("block {label} ends in opcode {op}, no terminator"),
        }
        Ok(None)
    }

    fn switch(
        &mut self, of: &Function, label: u32, t: &[u32], after: u32, flow: &Flow, pad: &str,
    ) -> Lifted<()> {
        let (selector, other) = (at(t, 0)?, at(t, 1)?);
        let unsigned = self.info_of(selector)?.base == "uint";
        let selector = self.of(selector)?;
        // Each target with its labels.
        let mut cases: Vec<(u32, String)> = Vec::new();
        for pair in t[2..].chunks_exact(2) {
            let text = if unsigned { format!("case {}u:", pair[0]) }
                else { format!("case {}:", pair[0] as i32) };
            match cases.iter_mut().find(|one| one.0 == pair[1]) {
                Some(one) => one.1 += &format!(" {text}"),
                None => cases.push((pair[1], text)),
            }
        }
        match cases.iter_mut().find(|one| one.0 == other) {
            Some(one) => one.1 += " default:",
            None => cases.push((other, "default:".into())),
        }
        let mut inside = Flow { in_switch: flow.looped.is_some(), switch_merge: Some(after),
            ..flow.clone() };
        inside.stops.push(after);
        let inner = format!("{pad}        ");
        self.line(pad, &format!("switch ({selector}) {{"));
        for (target, labels) in cases {
            self.line(pad, &format!("    {labels} {{"));
            // A case that runs into another runs that one's code after its own.
            self.branch(of, target, label, &inside, &inner)?;
            if !self.out.last().is_some_and(|line| leaves(line)) { self.line(&inner, "break;"); }
            self.line(pad, "    }");
        }
        self.line(pad, "}");
        if let Some([header, ..]) = flow.looped {
            // A break of the loop from inside: each switch it is in is left in turn.
            self.line(pad, &format!("if (_x{header}) {{"));
            self.line(pad, "    break;");
            self.line(pad, "}");
        }
        Ok(())
    }

    fn index_text(&self, id: u32) -> Lifted {
        match self.constants.get(&id) {
            Some(&value) => Ok(number(value + 0.)),
            None => self.of(id),
        }
    }

    /// A pointer's place through an access chain.
    fn chain(&mut self, base: u32, indices: &[u32]) -> Lifted {
        let pointer = self.info_of(base)?;
        if pointer.kind != Kind::Pointer && !indices.is_empty() { refuse!("an access through {base}, no pointer"); }
        let reach = self.io.get(&base).cloned().unwrap_or_default();
        let (mut text, mut ty, mut rest) = (self.of(base)?, pointer.element, indices);
        if reach.arrayed {
            text = format!("{}[{}]{}", reach.base, self.index_text(at(rest, 0)?)?, reach.member);
            ty = self.info(ty)?.part();
            rest = &rest[1..];
        }
        if reach.builtins {
            let k = self.index(at(rest, 0)?)?;
            let builtin = self.member(ty, k, 11).and_then(|one| one.first().copied());
            let Some(builtin) = builtin else { refuse!("a member of gl_PerVertex that is no built-in") };
            let name = self.builtin(builtin, pointer.storage == INPUT)?;
            text = if reach.arrayed { format!("{text}.{name}") } else { name.into() };
            ty = at(&self.info(ty)?.members, k)?;
            rest = &rest[1..];
        }
        for &index in rest {
            let of = self.info(ty)?;
            if of.kind == Kind::Struct {
                let k = self.index(index)?;
                text += &format!(".m{k}");
                ty = at(&of.members, k)?;
            } else {
                text += &format!("[{}]", self.index_text(index)?);
                ty = of.part();
            }
        }
        Ok(text)
    }

    fn assign(&mut self, one: &Instruction, pad: &str, text: &str) {
        self.line(pad, &format!("_r{} = {text};", one.id));
    }

    /// One instruction of a block.
    fn statement(&mut self, one: &Instruction, pad: &str) -> Lifted<()> {
        let (o, id) = (&one.operands, one.id);
        let text = match one.op {
            VARIABLE => return Ok(()),
            UNDEF => self.zero(one.ty)?,
            LOAD => {
                let from = at(o, 0)?;
                let kind = self.info(one.ty)?.kind;
                let text = self.of(from)?;
                if matches!(kind, Kind::Image | Kind::SampledImage) {
                    self.code.insert(id, text);
                    return Ok(());
                }
                match self.io.get(&from).cloned() {
                    Some(reach) if reach.arrayed => {
                        let of = self.info_of(from)?.element;
                        let length = self.info(of)?.length;
                        let n = self.index(length)?;
                        if n > 1024 { refuse!("an input of {n} vertices"); }
                        let each: Vec<_> = (0..n)
                            .map(|k| format!("{}[{k}]{}", reach.base, reach.member)).collect();
                        format!("{}({})", self.type_name(one.ty)?, each.join(", "))
                    }
                    Some(reach) if reach.builtins => refuse!("a load of gl_PerVertex whole"),
                    _ => text,
                }
            }
            STORE => {
                if self.io.get(&at(o, 0)?).is_some_and(|one| one.arrayed || one.builtins) {
                    refuse!("a store of an arrayed input or output whole");
                }
                let text = format!("{} = {};", self.of(o[0])?, self.of(at(o, 1)?)?);
                self.line(pad, &text);
                return Ok(());
            }
            COPY_MEMORY => {
                let text = format!("{} = {};", self.of(at(o, 0)?)?, self.of(at(o, 1)?)?);
                self.line(pad, &text);
                return Ok(());
            }
            ACCESS_CHAIN | IN_BOUNDS_ACCESS_CHAIN => {
                let text = self.chain(at(o, 0)?, &o[1..])?;
                self.code.insert(id, text);
                return Ok(());
            }
            PTR_ACCESS_CHAIN => refuse!("OpPtrAccessChain is not taken"),
            ARRAY_LENGTH => format!("uint({}.m{}.length())", self.of(at(o, 0)?)?, at(o, 1)?),
            COMPOSITE_INSERT => {
                let text = self.of(at(o, 1)?)?;
                self.assign(one, pad, &text);
                let part = self.extract(format!("_r{id}"), one.ty, &o[2..])?;
                let text = format!("{part} = {};", self.of(o[0])?);
                self.line(pad, &text);
                return Ok(());
            }
            VECTOR_INSERT_DYNAMIC => {
                let text = self.of(at(o, 0)?)?;
                self.assign(one, pad, &text);
                let text = format!("_r{id}[{}] = {};", self.of(at(o, 2)?)?, self.of(at(o, 1)?)?);
                self.line(pad, &text);
                return Ok(());
            }
            FUNCTION_CALL => {
                at(o, 0)?;
                let args = o[1..].iter().map(|&one| self.of(one)).collect::<Lifted<Vec<_>>>()?;
                let callee = if o[0] == self.entry.id { "main".into() } else { format!("_f{}", o[0]) };
                let call = format!("{callee}({})", args.join(", "));
                if self.info(one.ty)?.kind == Kind::Void {
                    self.line(pad, &format!("{call};"));
                    return Ok(());
                }
                call
            }
            EXT_INST => match self.library(one, pad)? {
                Some(text) => text,
                None => return Ok(()),
            },
            SAMPLED_IMAGE | IMAGE => {
                let text = self.of(at(o, 0)?)?;
                self.code.insert(id, text);
                return Ok(());
            }
            IMAGE_WRITE => {
                let text = self.store(one)?;
                self.line(pad, &text);
                return Ok(());
            }
            IMAGE_SAMPLE_IMPLICIT_LOD..=IMAGE_QUERY_SAMPLES => match self.image(one)? {
                Some(text) => text,
                None => refuse!("instruction opcode {} is not taken", one.op),
            },
            D_PDX..=FWIDTH_COARSE => {
                const NAMES: [&str; 9] = ["dFdx", "dFdy", "fwidth", "dFdxFine", "dFdyFine",
                    "fwidthFine", "dFdxCoarse", "dFdyCoarse", "fwidthCoarse"];
                format!("{}({})", NAMES[(one.op - D_PDX) as usize], self.of(at(o, 0)?)?)
            }
            EMIT_VERTEX => return Ok(self.line(pad, "EmitVertex();")),
            END_PRIMITIVE => return Ok(self.line(pad, "EndPrimitive();")),
            EMIT_STREAM_VERTEX | END_STREAM_PRIMITIVE => {
                let name = if one.op == EMIT_STREAM_VERTEX { "EmitStreamVertex" }
                    else { "EndStreamPrimitive" };
                let text = format!("{name}({});", self.of(at(o, 0)?)?);
                self.line(pad, &text);
                return Ok(());
            }
            CONTROL_BARRIER => return Ok(self.line(pad, "barrier();")),
            MEMORY_BARRIER => {
                let semantics = self.constant(at(o, 1)?)? as u32;
                // Each kind of memory alone, else all of it.
                let name = [(0x100, 0xc40, "Shared"), (0x40, 0xd00, "Buffer"), (0x800, 0x540, "Image"),
                    (0x400, 0x940, "AtomicCounter")].into_iter()
                    .find(|one| semantics & one.0 != 0 && semantics & one.1 == 0)
                    .map_or("", |one| one.2);
                self.line(pad, &format!("memoryBarrier{name}();"));
                return Ok(());
            }
            ATOMIC_LOAD..=ATOMIC_XOR => match self.atomic(one)? {
                text if one.op == ATOMIC_STORE => {
                    self.line(pad, &format!("{text};"));
                    return Ok(());
                }
                text => text,
            },
            I_ADD_CARRY..=S_MUL_EXTENDED => return self.extended(one, pad),
            _ => match self.value(one)? {
                Some(text) => text,
                None => refuse!("instruction opcode {} is not taken", one.op),
            },
        };
        self.assign(one, pad, &text);
        Ok(())
    }

    /// What gives two values, a structure's: GLSL's function writes them.
    fn extended(&mut self, one: &Instruction, pad: &str) -> Lifted<()> {
        let (o, id) = (&one.operands, one.id);
        let part = at(&self.info(one.ty)?.members, 0)?;
        let zero = self.zero(part)?;
        let text = format!("{}({zero}, {zero})", self.type_name(one.ty)?);
        self.assign(one, pad, &text);
        let base = if one.op == S_MUL_EXTENDED { "int" } else { "uint" };
        let (a, b) = (self.cast(at(o, 0)?, base)?, self.cast(at(o, 1)?, base)?);
        self.line(pad, &match one.op {
            I_ADD_CARRY => format!("_r{id}.m0 = uaddCarry({a}, {b}, _r{id}.m1);"),
            I_SUB_BORROW => format!("_r{id}.m0 = usubBorrow({a}, {b}, _r{id}.m1);"),
            U_MUL_EXTENDED => format!("umulExtended({a}, {b}, _r{id}.m1, _r{id}.m0);"),
            _ => format!("imulExtended({a}, {b}, _r{id}.m1, _r{id}.m0);"),
        });
        Ok(())
    }

    // Images.

    fn shape(&mut self, id: u32) -> Lifted<Shape> {
        let of = self.info_of(id)?;
        let image = if of.kind == Kind::SampledImage { self.info(of.element)? } else { of };
        if image.kind != Kind::Image { refuse!("id {id} is no image"); }
        Ok(image.shape)
    }

    /// A coordinate's first components, as a base.
    fn coordinate(&mut self, id: u32, count: u32, base: &str) -> Lifted {
        let of = self.info_of(id)?;
        let size = if of.kind == Kind::Vector { of.size } else { 1 };
        let mut text = self.of(id)?;
        if size > count { text = format!("{text}.{}", &"xyzw"[..count as usize]); }
        if of.base != base {
            let to = if count == 1 || of.kind != Kind::Vector { base.into() }
                else { vector_of(base, count) };
            text = format!("{to}({text})");
        }
        Ok(text)
    }

    fn lane(&mut self, id: u32, k: u32) -> Lifted {
        let vector = self.info_of(id)?.kind == Kind::Vector;
        Ok(if vector { format!("{}.{}", self.of(id)?, component(k)?) } else { self.of(id)? })
    }

    /// A lookup, a fetch, a gather, a load or a question of an image.
    fn image(&mut self, one: &Instruction) -> Lifted<Option<String>> {
        let o = &one.operands;
        let s = self.of(at(o, 0)?)?;
        let shape = match one.op {
            IMAGE_QUERY_SIZE_LOD | IMAGE_QUERY_LOD | IMAGE_QUERY_LEVELS => Shape::default(),
            _ => self.shape(o[0])?,
        };
        let storage = shape.usage == 2;
        let needed = shape.needed();
        let base = self.info(one.ty)?.base;
        let given = |own: &Self, place: usize, bit: u32| {
            own.operands(o, place)?[bit as usize].map(|id| own.of(id)).transpose()
        };
        let (text, from) = match one.op {
            IMAGE_SAMPLE_IMPLICIT_LOD..=IMAGE_SAMPLE_PROJ_DREF_EXPLICIT_LOD => {
                (self.sample(one, &s, needed)?, if base.is_empty() { "float" } else { base })
            }
            IMAGE_FETCH => {
                let lod = given(self, 2, LOD)?.unwrap_or_else(|| "0".into());
                let sample = given(self, 2, SAMPLE)?.unwrap_or_else(|| "0".into());
                let extra = match shape.dim {
                    _ if shape.ms => format!(", {sample}"),
                    4 | 5 => String::new(),
                    _ => format!(", {lod}"),
                };
                let offset = given(self, 2, CONST_OFFSET)?.or(given(self, 2, OFFSET)?);
                let place = self.coordinate(at(o, 1)?, needed, "int")?;
                (match offset {
                    Some(offset) => format!("texelFetchOffset({s}, {place}{extra}, {offset})"),
                    None => format!("texelFetch({s}, {place}{extra})"),
                }, base)
            }
            IMAGE_GATHER | IMAGE_DREF_GATHER => {
                let third = if one.op == IMAGE_DREF_GATHER { self.of(at(o, 2)?)? }
                    else { number(self.constant(at(o, 2)?)? + 0.) };
                let place = self.coordinate(at(o, 1)?, needed, "float")?;
                let offset = given(self, 3, CONST_OFFSET)?.or(given(self, 3, OFFSET)?);
                let several = given(self, 3, CONST_OFFSETS)?;
                (match (several, offset) {
                    (Some(all), _) => format!("textureGatherOffsets({s}, {place}, {all}, {third})"),
                    (_, Some(one)) => format!("textureGatherOffset({s}, {place}, {one}, {third})"),
                    _ => format!("textureGather({s}, {place}, {third})"),
                }, base)
            }
            IMAGE_READ => {
                let sample = given(self, 2, SAMPLE)?.map_or_else(String::new, |one| format!(", {one}"));
                let place = self.coordinate(at(o, 1)?, needed, "int")?;
                (format!("imageLoad({s}, {place}{sample})"), self.info(shape.sampled)?.base)
            }
            IMAGE_QUERY_SIZE_LOD => {
                (format!("textureSize({s}, {})", self.cast(at(o, 1)?, "int")?), "int")
            }
            IMAGE_QUERY_SIZE => {
                (format!("{}Size({s})", if storage { "image" } else { "texture" }), "int")
            }
            IMAGE_QUERY_LOD => (format!("textureQueryLod({s}, {})", self.of(at(o, 1)?)?), base),
            IMAGE_QUERY_LEVELS => (format!("textureQueryLevels({s})"), "int"),
            IMAGE_QUERY_SAMPLES => {
                (format!("{}Samples({s})", if storage { "image" } else { "texture" }), "int")
            }
            _ => return Ok(None),
        };
        self.result(text, from, one.ty).map(Some)
    }

    /// The image operands from `place` on, each by its bit's number; what the gradients are of along
    /// y is last.
    fn operands(&self, o: &[u32], place: usize) -> Lifted<[Option<u32>; 9]> {
        let mask = o.get(place).copied().unwrap_or(0);
        if mask & !0xff != 0 { refuse!("image operands {mask:#x} are not taken"); }
        if mask & 0x80 != 0 { refuse!("a minimum level of detail (MinLod) is not taken"); }
        let mut ids = [None; 9];
        let mut next = place + 1;
        for bit in (0..7).filter(|bit| mask & 1 << bit != 0) {
            ids[bit] = Some(at(o, next)?);
            next += 1;
            if bit == GRAD as usize {
                ids[8] = Some(at(o, next)?);
                next += 1;
            }
        }
        Ok(ids)
    }

    fn sample(&mut self, one: &Instruction, s: &str, n: u32) -> Lifted {
        let o = &one.operands;
        let proj = one.op >= IMAGE_SAMPLE_PROJ_IMPLICIT_LOD;
        let compared = (one.op - IMAGE_SAMPLE_IMPLICIT_LOD) & 2 != 0;
        let ids = self.operands(o, if compared { 3 } else { 2 })?;
        let text = |bit: usize| ids[bit].map(|id| self.of(id)).transpose();
        let (bias, lod, x, y) = (text(0)?, text(LOD as usize)?, text(GRAD as usize)?, text(8)?);
        let offset = text(CONST_OFFSET as usize)?.or(text(OFFSET as usize)?);
        // The coordinate may hold more components than the image needs (section 3.32.10): GLSL's
        // lookups take exactly theirs, a projective one's q after them, and the reference last.
        let coordinate = at(o, 1)?;
        let mut place = self.coordinate(coordinate, n + proj as u32, "float")?;
        let mut comparison = String::new();
        if compared {
            let reference = self.of(at(o, 2)?)?;
            place = match (n, proj) {
                (4, _) => {
                    comparison = format!(", {reference}");
                    place
                }
                (1, true) => format!("vec4({}, 0.0, {reference}, {})", self.lane(coordinate, 0)?,
                    self.lane(coordinate, 1)?),
                (_, true) => format!("vec4({}, {reference}, {})",
                    self.coordinate(coordinate, 2, "float")?, self.lane(coordinate, 2)?),
                (1, _) => format!("vec3({place}, 0.0, {reference})"),
                _ => format!("vec{}({place}, {reference})", n + 1),
            };
        }
        let off = if offset.is_some() { "Offset" } else { "" };
        let offset = offset.map_or_else(String::new, |one| format!(", {one}"));
        let name = if proj { "textureProj" } else { "texture" };
        Ok(match (x, y, lod) {
            (Some(x), Some(y), _) => {
                format!("{name}Grad{off}({s}, {place}{comparison}, {x}, {y}{offset})")
            }
            (_, _, Some(lod)) => format!("{name}Lod{off}({s}, {place}{comparison}, {lod}{offset})"),
            _ => {
                let bias = bias.map_or_else(String::new, |one| format!(", {one}"));
                format!("{name}{off}({s}, {place}{comparison}{offset}{bias})")
            }
        })
    }

    fn store(&mut self, one: &Instruction) -> Lifted {
        let o = &one.operands;
        let (s, shape) = (self.of(at(o, 0)?)?, self.shape(o[0])?);
        let sample = self.operands(o, 3)?[SAMPLE as usize].map(|id| self.of(id)).transpose()?
            .map_or_else(String::new, |one| format!(", {one}"));
        let place = self.coordinate(at(o, 1)?, shape.needed(), "int")?;
        let base = self.info(shape.sampled)?.base;
        Ok(format!("imageStore({s}, {place}{sample}, {});", self.cast(at(o, 2)?, base)?))
    }

    /// GLSL's atomic function of a place, or an atomic counter's.
    fn atomic(&mut self, one: &Instruction) -> Lifted {
        let (o, op) = (&one.operands, one.op);
        let place = self.of(at(o, 0)?)?;
        if self.info_of(o[0])?.storage == ATOMIC_COUNTER {
            return Ok(match op {
                ATOMIC_LOAD => format!("atomicCounter({place})"),
                ATOMIC_I_INCREMENT => format!("atomicCounterIncrement({place})"),
                // SPIR-V answers the value before; GLSL the value after.
                ATOMIC_I_DECREMENT => format!("(atomicCounterDecrement({place}) + 1u)"),
                _ => refuse!("atomic opcode {op} on an atomic counter is not taken"),
            });
        }
        if op == ATOMIC_STORE {
            return Ok(format!("atomicExchange({place}, {})", self.of(at(o, 3)?)?));
        }
        let base = self.info(one.ty)?.base;
        let name = match op {
            ATOMIC_LOAD => return Ok(place),
            ATOMIC_COMPARE_EXCHANGE | ATOMIC_COMPARE_EXCHANGE_WEAK => {
                let (to, from) = (self.cast(at(o, 4)?, base)?, self.cast(at(o, 5)?, base)?);
                return Ok(format!("atomicCompSwap({place}, {from}, {to})"));
            }
            ATOMIC_I_INCREMENT => return Ok(format!("atomicAdd({place}, {})", literal(1., base))),
            ATOMIC_I_DECREMENT => {
                let less = if base == "uint" { "0xffffffffu" } else { "-1" };
                return Ok(format!("atomicAdd({place}, {less})"));
            }
            ATOMIC_I_SUB => {
                return Ok(format!("atomicAdd({place}, -{})", self.cast(at(o, 3)?, base)?));
            }
            ATOMIC_EXCHANGE => "Exchange",
            ATOMIC_I_ADD => "Add",
            ATOMIC_S_MIN | ATOMIC_U_MIN => "Min",
            ATOMIC_S_MAX | ATOMIC_U_MAX => "Max",
            ATOMIC_AND => "And",
            ATOMIC_OR => "Or",
            _ => "Xor",
        };
        Ok(format!("atomic{name}({place}, {})", self.cast(at(o, 3)?, base)?))
    }

    /// An instruction of GLSL.std.450; None where it is written already.
    fn library(&mut self, one: &Instruction, pad: &str) -> Lifted<Option<String>> {
        let (number, args) = (at(&one.operands, 1)?, &one.operands[2..]);
        let of = |own: &Self, k: usize| own.of(at(args, k)?);
        let id = one.id;
        match number {
            35 => return Ok(Some(format!("modf({}, {})", of(self, 0)?, of(self, 1)?))),
            51 => return Ok(Some(format!("frexp({}, {})", of(self, 0)?, of(self, 1)?))),
            36 | 52 => {
                let name = if number == 36 { "modf" } else { "frexp" };
                let text = format!("_r{id}.m0 = {name}({}, _r{id}.m1);", of(self, 0)?);
                self.line(pad, &text);
                return Ok(None);
            }
            76 => return Ok(Some(format!("interpolateAtCentroid({})", of(self, 0)?))),
            77 => {
                let sample = self.cast(at(args, 1)?, "int")?;
                return Ok(Some(format!("interpolateAtSample({}, {sample})", of(self, 0)?)));
            }
            78 => return Ok(Some(format!("interpolateAtOffset({}, {})", of(self, 0)?, of(self, 1)?))),
            _ => (),
        }
        let name = LIBRARY.get(number as usize).copied().unwrap_or("");
        if name.is_empty() { refuse!("GLSL.std.450 instruction {number} is not taken"); }
        let base = match number {
            5 | 7 | 39 | 42 | 45 | 74 => "int",
            38 | 41 | 44 | 75 => "uint",
            _ => "",
        };
        let texts = args.iter().map(|&one| {
            if base.is_empty() { self.of(one) } else { self.cast(one, base) }
        }).collect::<Lifted<Vec<_>>>()?;
        let text = format!("{name}({})", texts.join(", "));
        let from = if (73..=75).contains(&number) { "int" } else { base };
        if from.is_empty() { Ok(Some(text)) } else { self.result(text, from, one.ty).map(Some) }
    }
}

impl Type {
    /// What an index into it is of, no type for what has no parts.
    fn part(&self) -> u32 {
        match self.kind {
            Kind::Vector | Kind::Matrix | Kind::Array | Kind::Runtime => self.element,
            _ => 0,
        }
    }
}

impl Shape {
    /// The components it is addressed by: its dimensions' and the layer's.
    fn needed(&self) -> u32 {
        [1, 2, 3, 3, 2, 1].get(self.dim as usize).copied().unwrap_or(1) + self.arrayed as u32
    }
}

/// Whether a line goes elsewhere than to the next.
fn leaves(line: &str) -> bool {
    let Some(line) = line.strip_suffix(';') else { return false };
    ["break", "continue", "return", "discard"].iter().any(|one| line.ends_with(one))
        || line.rfind("return ").is_some_and(|at| !line[at..].contains(';'))
}
