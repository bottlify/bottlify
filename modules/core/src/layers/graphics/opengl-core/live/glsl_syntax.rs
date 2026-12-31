/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Small typed GLSL front end. All references in an instruction point
//! backwards into its own unit. No token from the input is emitted as WGSL.

#[path="glsl_compute.rs"]
pub mod compute;

pub const FLOAT: u8 = 0;
pub const INT: u8 = 1;
pub const UINT: u8 = 2;
pub const BOOL: u8 = 3;
pub const DOUBLE: u8 = 4;
pub const IMAGE: u8 = 5;
pub const CUBE_MAP: u8 = 6;
pub const ATOMIC: u8 = 7;
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Ty {
    pub base: u8,
    pub cols: u8,
    pub rows: u8,
}
pub const fn vector(base: u8, rows: u8) -> Ty {
    Ty {
        base,
        cols: 1,
        rows,
    }
}
pub const V4: Ty = vector(FLOAT, 4);
pub const F: Ty = vector(FLOAT, 1);
pub const B: Ty = vector(BOOL, 1);
const N: Ty = vector(INT, 1);
fn dim(x: u8) -> Option<u8> {
    (b'2'..=b'4').contains(&x).then(|| x - b'0')
}
fn ty(s: &str) -> Option<Ty> {
    Some(match s {
        "float" => F,
        "int" => N,
        "uint" => vector(UINT, 1),
        "bool" => B,
        "sampler2D" => vector(IMAGE, 1),
        "samplerCube" => vector(CUBE_MAP, 1),
        _ if s.starts_with("mat") => {
            let b = s.as_bytes();
            let cols = dim(*b.get(3)?)?;
            let rows = match b.len() {
                4 => cols,
                6 if b[4] == b'x' => dim(b[5])?,
                _ => return None,
            };
            Ty {
                base: FLOAT,
                cols,
                rows,
            }
        }
        _ => {
            let (&n, prefix) = s.as_bytes().split_last()?;
            vector(
                match prefix {
                    b"vec" => FLOAT,
                    b"ivec" => INT,
                    b"uvec" => UINT,
                    b"bvec" => BOOL,
                    _ => return None,
                },
                dim(n)?,
            )
        }
    })
}
impl Ty {
    // Match the JS executable's f32 storage for doubles. Keep the declared
    // type for linking, reflection and uniform setter validation.
    pub fn stored(self) -> Self {
        if self.base == DOUBLE { Self { base: FLOAT, ..self } } else { self }
    }
    pub fn gl(self) -> u32 {
        if self.cols > 1 {
            return [
                [0x8b5a, 0x8b65, 0x8b66],
                [0x8b67, 0x8b5b, 0x8b68],
                [0x8b69, 0x8b6a, 0x8b5c],
            ][self.cols as usize - 2][self.rows as usize - 2];
        }
        if self.rows == 1 {
            return [0x1406, 0x1404, 0x1405, 0x8b56, 0x140a, 0x8b5e, 0x8b60, 0x92db][self.base as usize];
        }
        [0x8b50, 0x8b53, 0x8dc6, 0x8b57][self.base as usize] + self.rows as u32 - 2
    }
}
pub const UNIFORM: u8 = 1;
pub const ATTRIB: u8 = 2;
pub const OUT: u8 = 3;
pub const IN: u8 = 4;
pub const RESULT: u8 = 5;
pub const LOCAL_VAR: u8 = 6;
pub const MAX: usize = 64;
pub type Name = [u8; 64];
pub fn label(s: &str) -> Option<Name> {
    if s.len() > 63 || s.is_empty() || s.as_bytes()[0].is_ascii_digit() || !s.bytes().all(ident) {
        return None;
    }
    let mut name = [0; 64];
    name[..s.len()].copy_from_slice(s.as_bytes());
    Some(name)
}
pub fn short(n: &Name) -> &[u8] {
    &n[..n.iter().position(|&b| b == 0).unwrap_or(n.len())]
}
fn ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}
pub const MEMBER: u8 = 7;
pub const COUNTER: u8 = 8;
const SIGNATURE: u8 = 9;
pub const IMPLEMENTATION: u8 = 10;
pub const SUB_UNIFORM: u8 = 11;

#[derive(Clone, Copy, Default)]
struct Subroutine {
    signature: usize,
    parameter: Option<Ty>,
    first: usize,
    slot: Option<u32>,
}

#[derive(Clone, Copy, Default, PartialEq)]
pub struct Member {
    pub block: usize,
    pub offset: usize,
    pub stride: usize,
    pub row_major: bool,
    pub matrix_stride: usize,
}
#[derive(Clone, Copy)]
pub struct Block {
    pub name: Name,
    pub instance: Name,
    pub first: usize,
    pub members: usize,
    pub size: usize,
    pub count: usize,
    pub array: bool,
    pub binding: Option<usize>,
    pub packing: u8,
    pub storage: bool,
}

#[derive(Clone, Copy, Default, PartialEq)]
pub struct Xfb {
    pub buffer: Option<usize>,
    pub offset: Option<u32>,
    pub stride: Option<u32>,
}

#[derive(Clone, Copy)]
pub struct Symbol {
    pub xfb: Xfb,
    pub name: Name,
    pub kind: u8,
    pub ty: Ty,
    pub size: u8,
    pub array: bool,
    pub used: bool,
    pub location: u8,
    pub output_index: u8,
    pub assigned: u16,
    pub member: Member,
    pub initial: Option<[u32; 4]>,
}
pub const NUMBER: u8 = 1;
pub const READ: u8 = 2;
pub const MAKE: u8 = 3;
pub const MASK: u8 = 4;
pub const NEG: u8 = 5;
pub const SELECT: u8 = 6;
pub const SAMPLE: u8 = 7;
pub const POSITION: u8 = 8;
pub const COLOR_IN: u8 = 9;
pub const TRANSFORM: u8 = 10;
pub const DOT: u8 = 11;
pub const NORM: u8 = 12;
pub const MIX: u8 = 13;
pub const CLAMP: u8 = 14;
pub const SUBSCRIPT: u8 = 15;
pub const TEXCOORD: u8 = 16;
pub const DRAW_PARAMETER: u8 = 17;
pub const COMPARE: u8 = 18;
pub const AND: u8 = 19;
pub const DISCARD: u8 = 20;
pub const COUNTER_CALL: u8 = 21;
pub const SUBROUTINE_CALL: u8 = 22;
pub const RELATIONS: [&str; 6] = ["==", "!=", "<", "<=", ">", ">="];
#[derive(Clone, Copy)]
pub struct Step {
    pub op: u8,
    pub ty: Ty,
    pub data: u32,
    pub args: [u16; 4],
    pub count: u8,
}
pub struct Unit {
    pub kernel: u32,
    pub refs: u32,
    pub output_layout: Xfb,
    pub blocks: [Block; MAX],
    pub block_count: usize,
    pub names: [Symbol; MAX],
    pub len: usize,
    subroutines: [Subroutine; MAX],
    // Instructions before main are typed templates for subroutine calls.
    pub main: usize,
    pub code: [Step; 512],
    pub end: usize,
    pub result: u16,
    // Built-in draw slots have fixed locations and no user-visible bindings.
    pub frag_data: [u16; 4],
    // Per-symbol expression ids for named fragment outputs, before link.
    pub outputs: [[u16; 4]; MAX],
    pub color: u16,
    pub uv: [u16; 8],
    pub tex_mask: u32,
    pub uses_color: bool,
    // Vertex outputs and fragment inputs are reflected in first-use order.
    pub builtins: [Option<&'static str>; 3],
    pub attribute_mask: u32,
}
impl Unit {
    pub fn subroutine_symbols(&self, kind: u8) -> impl Iterator<Item = (usize, &Symbol)> {
        self.symbols().iter().enumerate()
            .filter(move |(_, v)| v.kind == kind && (kind != SUB_UNIFORM || v.used))
    }
    pub fn body(&self, function: usize) -> (usize, usize) {
        (self.subroutines[function].first, self.names[function].assigned as usize)
    }
    pub fn compatible_subroutines(&self, uniform: usize) -> impl Iterator<Item = usize> + '_ {
        let signature = self.subroutines[uniform].signature;
        self.subroutine_symbols(IMPLEMENTATION).filter_map(move |(i, _)|
            (self.subroutines[i].signature == signature).then_some(i))
    }
    pub fn stage_info(&self, slots: &mut [u16; MAX]) -> Result<[i32; 5], &'static [u8]> {
        let mut info = [0; 5];
        for (k, kind) in [IMPLEMENTATION, SUB_UNIFORM].into_iter().enumerate() {
            let limit = if kind == IMPLEMENTATION { 256 } else { 1024 };
            let mut taken = [0u32; 32];
            for (i, v) in self.subroutine_symbols(kind) {
                info[k] += 1;
                info[3 + k] = info[3 + k].max(short(&v.name).len() as i32 + 1);
                if let Some(slot) = self.subroutines[i].slot {
                    if slot >= limit || taken[slot as usize / 32] & (1 << (slot % 32)) != 0 {
                        return Err(b"invalid or duplicate subroutine index or location");
                    }
                    taken[slot as usize / 32] |= 1 << (slot % 32);
                }
            }
            // Reserve explicit slots first, then fill holes in declaration order.
            let mut free = (0..limit).filter(|&i| taken[i as usize / 32] & (1 << (i % 32)) == 0);
            for (i, _) in self.subroutine_symbols(kind) {
                let slot = match self.subroutines[i].slot {
                    Some(slot) => slot,
                    None => free.next().ok_or(&b"too many subroutines"[..])?,
                };
                slots[i] = slot as u16;
                if kind == SUB_UNIFORM { info[2] = info[2].max(slot as i32 + 1); }
            }
        }
        Ok(info)
    }
    fn builtin(&mut self, name: &'static str) {
        if !self.builtins.contains(&Some(name)) {
            if let Some(slot) = self.builtins.iter_mut().find(|x| x.is_none()) {
                *slot = Some(name);
            }
        }
    }
    pub fn writes_data(&self) -> bool {
        self.frag_data != [0; 4]
    }
    pub fn symbols(&self) -> &[Symbol] {
        &self.names[..self.len]
    }
    fn index(&self, s: &str) -> Option<usize> {
        let name = label(s)?;
        self.symbols().iter().position(|v| v.name == name)
    }
    fn declare(
        &mut self,
        s: &str,
        kind: u8,
        t: Ty,
        size: u8,
        array: bool,
        location: u8,
    ) -> Option<usize> {
        if (kind != MEMBER && self.index(s).is_some())
            || s.starts_with("gl_")
            || ty(s).is_some()
            || matches!(
                s,
                "void" | "main" | "if" | "else" | "true" | "false" | "return"
            )
        {
            return None;
        }
        let id = self.len;
        *self.names.get_mut(id)? = Symbol {
            name: label(s)?,
            xfb: Xfb::default(),
            kind,
            ty: t,
            size,
            array,
            used: false,
            location,
            output_index: 0,
            assigned: 0,
            member: Member::default(),
            initial: None,
        };
        self.len += 1;
        Some(id)
    }
    fn push(&mut self, op: u8, ty: Ty, data: u32, values: &[u16]) -> Option<u16> {
        if op == POSITION {
            self.attribute_mask |= 1;
        }
        let mut args = [0; 4];
        args[..values.len()].copy_from_slice(values);
        let id = self.end;
        *self.code.get_mut(id)? = Step {
            op,
            ty,
            data,
            args,
            count: values.len() as u8,
        };
        self.end += 1;
        Some(id as u16)
    }
    fn shape(&self, id: u16) -> Ty {
        self.code[id as usize].ty
    }
}

// One pass, ASCII only. Comments and the version line never reach the grammar.
struct Parser<'a, 'b> {
    rest: &'a str,
    token: &'a str,
    unit: &'b mut Unit,
    frag: bool,
}
impl<'a> Parser<'a, '_> {
    fn next(&mut self) -> Option<&'a str> {
        let old = self.token;
        loop {
            let r = self.rest.trim_start();
            if r.starts_with("//") {
                self.rest = r.split_once(['\n', '\r']).map_or("", |x| x.1);
                continue;
            }
            if let Some(comment) = r.strip_prefix("/*") {
                self.rest = comment.split_once("*/")?.1;
                continue;
            }
            if r.is_empty() {
                self.token = "";
                self.rest = "";
                return Some(old);
            }
            let b = r.as_bytes();
            let mut k = 1;
            if b[0].is_ascii_digit() || b[0] == b'.' && b.get(1).is_some_and(u8::is_ascii_digit) {
                while k < b.len()
                    && (b[k].is_ascii_digit()
                        || matches!(b[k], b'.' | b'e' | b'E')
                        || matches!(b[k], b'+' | b'-') && matches!(b[k - 1], b'e' | b'E'))
                {
                    k += 1;
                }
            } else if matches!(b[0], b'<' | b'>' | b'=' | b'!' | b'*')
                && b.get(1) == Some(&b'=')
                || r.starts_with("&&")
            {
                k = 2;
            } else if ident(b[0]) {
                while k < b.len() && ident(b[k]) {
                    k += 1;
                }
            }
            self.token = &r[..k];
            self.rest = &r[k..];
            return Some(old);
        }
    }
    fn take(&mut self, s: &str) -> Option<()> {
        if self.token != s {
            return None;
        }
        self.next()?;
        Some(())
    }
    fn literal(&mut self, base: u8) -> Option<u32> {
        let neg = self.token == "-";
        if neg {
            self.next()?;
        }
        let s = self.next()?;
        match base {
            FLOAT | DOUBLE => {
                let x = s.parse::<f32>().ok()?;
                if !x.is_finite() {
                    return None;
                }
                Some((if neg { -x } else { x }).to_bits())
            }
            INT => {
                let x = s.parse::<i32>().ok()?;
                Some((if neg { -x } else { x }) as u32)
            }
            BOOL if !neg && matches!(s, "true" | "false") => Some((s == "true") as u32),
            _ => None,
        }
    }
    fn initial(&mut self, t: Ty) -> Option<[u32; 4]> {
        let mut words = [0; 4];
        if t.cols != 1 {
            return None;
        }
        if t.rows == 1 {
            words[0] = self.literal(t.base)?;
        } else {
            if ty(self.next()?)? != t {
                return None;
            }
            self.take("(")?;
            let first = self.literal(t.base)?;
            words[0] = first;
            if self.token == ")" {
                words[1..t.rows as usize].fill(first);
            } else {
                for word in &mut words[1..t.rows as usize] {
                    self.take(",")?;
                    *word = self.literal(t.base)?;
                }
            }
            self.take(")")?;
        }
        Some(words)
    }
    fn interface_block(&mut self, name: &str, packing: u8, binding: Option<usize>, row: bool, storage: bool) -> Option<()> {
        let name = label(name)?;
        let compact = packing == 4; // std430
        let mut block_align = if compact { 1 } else { 16 };
        let block = self.unit.block_count;
        if self.unit.blocks[..block].iter().any(|b| b.name == name) {
            return None;
        }
        let first = self.unit.len;
        let mut end = 0usize;
        self.take("{")?;
        while self.token != "}" {
            let mut major = row;
            if self.token == "layout" {
                self.next()?;
                self.take("(")?;
                major = match self.next()? {
                    "row_major" => true,
                    "column_major" => false,
                    _ => return None,
                };
                self.take(")")?;
            }
            let t = ty(self.next()?)?;
            if t.base >= IMAGE { return None; }
            loop {
                let field = self.next()?;
                let array = self.token == "[";
                let size = if array {
                    self.next()?;
                    let runtime = self.unit.kernel != 0 && storage && self.token == "]";
                    let n = if runtime { 0 } else { self.next()?.parse::<u8>().ok()? };
                    self.take("]")?;
                    if n == 0 && !runtime { return None; }
                    n
                } else { 1 };
                let i = self.unit.declare(field, MEMBER, t, size, array, 255)?;
                if self.unit.names[first..i].iter().any(|v| v.name == self.unit.names[i].name) {
                    return None;
                }
                // std430 keeps the natural vector alignment for arrays and matrices.
                let matrix = t.cols > 1;
                let width = if matrix && major { t.cols } else { t.rows } as usize;
                let align = if (!compact && (matrix || array)) || width >= 3 { 16 } else { 4 * width };
                block_align = block_align.max(align);
                let offset = end.next_multiple_of(align);
                let matrix_stride = if matrix { align } else { 0 };
                let bytes = if matrix {
                    matrix_stride * (if major { t.rows } else { t.cols }) as usize
                } else { 4 * width };
                let stride = if array { bytes.next_multiple_of(align) } else { 0 };
                self.unit.names[i].member = Member { block, offset, stride, matrix_stride,
                    row_major: matrix && major };
                end = offset + if array { stride * size as usize } else { bytes };
                if self.token != "," { break; }
                self.next()?;
            }
            self.take(";")?;
        }
        self.next()?;
        let members = self.unit.len - first;
        if members == 0 { return None; }
        let mut instance = [0; 64];
        if self.token != ";" {
            instance = label(self.next()?)?;
            if self.unit.blocks[..block].iter().any(|b| b.instance == instance)
                || self.unit.names[..first].iter().any(|v| v.name == instance) { return None; }
            // Reflection uses the block type, even if the instance differs across stages.
            let prefix = short(&name);
            for v in &mut self.unit.names[first..first + members] {
                let len = short(&v.name).len();
                if prefix.len() + 1 + len > 63 { return None; }
                v.name.copy_within(..len, prefix.len() + 1);
                v.name[..prefix.len()].copy_from_slice(prefix);
                v.name[prefix.len()] = b'.';
            }
        } else if self.unit.names[first..first+members].iter().any(|v|
            self.unit.names[..first].iter().any(|u| u.name == v.name)) {
            return None;
        }
        let array = self.token == "[";
        let count = if array {
            self.next()?;
            let n = self.next()?.parse::<usize>().ok()?;
            self.take("]")?;
            if n == 0 { return None; }
            n
        } else { 1 };
        self.take(";")?;
        let limit = if storage { 8 } else { 24 };
        if binding.is_some_and(|b| b >= limit || count > limit - b) { return None; }
        self.unit.blocks[block] = Block { name, instance, first, members, count, array,
            binding, packing, storage, size: end.next_multiple_of(block_align) };
        self.unit.block_count += 1;
        Some(())
    }
    // A single return expression with zero or one argument. Keep the typed
    // body so the first compatible implementation can be inlined at each call.
    fn subroutine(&mut self, location: Option<u32>, index: Option<u32>) -> Option<()> {
        self.take("subroutine")?;
        if self.token == "uniform" {
            if index.is_some() { return None; }
            self.next()?;
            let kind = self.next()?;
            let signature = self.unit.index(kind)?;
            let sig = self.unit.names[signature];
            if sig.kind != SIGNATURE { return None; }
            let name = self.next()?;
            let i = self.unit.declare(name, SUB_UNIFORM, sig.ty, 1, false, 255)?;
            self.unit.subroutines[i] = Subroutine { signature, slot: location, ..Default::default() };
            return self.take(";");
        }
        if location.is_some() { return None; }
        let implementation = self.token == "(";
        let kind = if implementation { IMPLEMENTATION } else { SIGNATURE };
        let signature = if implementation {
            self.next()?;
            let name = self.next()?;
            self.take(")")?;
            self.unit.index(name)?
        } else {
            if index.is_some() { return None; }
            self.unit.len
        };
        let result = ty(self.next()?)?;
        if result.base >= IMAGE { return None; }
        let name = self.next()?;
        let i = self.unit.declare(name, kind, result, 1, false, 255)?;
        self.take("(")?;
        let first = self.unit.end;
        let mut parameter = None;
        if self.token != ")" {
            let t = ty(self.next()?)?;
            if t.base >= IMAGE { return None; }
            parameter = Some(t);
            if implementation {
                let arg = self.next()?;
                let local = self.unit.declare(arg, LOCAL_VAR, t, 1, false, 255)?;
                let id = self.unit.push(NUMBER, t, 0, &[])?;
                self.unit.names[local].assigned = id;
            } else if self.token != ")" {
                label(self.next()?)?;
            }
        }
        self.take(")")?;
        self.unit.subroutines[i] = Subroutine { signature, parameter, first, slot: index };
        if !implementation { return self.take(";"); }
        let sig = self.unit.names[signature];
        if sig.kind != SIGNATURE || sig.ty != result
            || self.unit.subroutines[signature].parameter != parameter {
            return None;
        }
        self.take("{")?;
        self.take("return")?;
        let value = self.expr(0, 0)?;
        if self.unit.shape(value) != result || self.unit.code[first..self.unit.end].iter()
            .any(|v| matches!(v.op, READ | SAMPLE | POSITION | COLOR_IN | TRANSFORM | TEXCOORD
                | DRAW_PARAMETER | COUNTER_CALL)) {
            return None;
        }
        self.unit.names[i].assigned = value;
        self.unit.len = i + 1;
        self.take(";")?;
        self.take("}")
    }
    fn subroutine_call(&mut self, i: usize, depth: u8) -> Option<u16> {
        if self.unit.main == 0 { return None; }
        let f = self.unit.compatible_subroutines(i).next()?;
        let body = self.unit.subroutines[f];
        self.take("(")?;
        let arg = if let Some(t) = body.parameter {
            let value = self.expr(depth, 0)?;
            if self.unit.shape(value) != t { return None; }
            Some(value)
        } else { None };
        self.take(")")?;
        self.unit.names[i].used = true;
        // The implementation is selected at draw time, after linking assigns slots.
        self.unit.push(SUBROUTINE_CALL, self.unit.names[i].ty, i as u32, arg.as_slice())
    }
    fn parse(&mut self) -> Option<()> {
        self.next()?;
        let mut modern = false;
        let mut version_number = 110;
        if self.token == "#" {
            self.take("#")?;
            self.take("version")?;
            let version = self.next()?;
            version_number = version.parse::<u32>().ok()?;
            modern = !matches!(version, "110" | "120");
            if !matches!(
                version,
                "110"
                    | "120"
                    | "130"
                    | "140"
                    | "150"
                    | "330"
                    | "400"
                    | "410"
                    | "420"
                    | "430"
                    | "440"
                    | "450"
                    | "460"
            ) {
                return None;
            }
            if matches!(self.token, "core" | "compatibility") {
                self.next()?;
            }
        }
        self.unit.end = 1;
        let mut next_counter = 0;
        while self.token != "void" {
            let mut xfb = Xfb::default();
            let mut sub_index = None;
            let mut sub_location = None;
            let mut offset = None;
            let mut loc = 255;
            let mut output_index = None;
            let mut packing = 0;
            let mut binding = None;
            let mut row = false;
            let mut block_layout = false;
            while self.token == "layout" {
                self.next()?;
                self.take("(")?;
                if matches!(self.token, "xfb_buffer" | "xfb_offset" | "xfb_stride") {
                    if version_number < 440 { return None; }
                    loop {
                        let key = self.next()?;
                        self.take("=")?;
                        let value = self.next()?.parse::<u32>().ok()?;
                        match key {
                            "xfb_buffer" => xfb.buffer = Some(value as usize),
                            "xfb_offset" => xfb.offset = Some(value),
                            "xfb_stride" => xfb.stride = Some(value),
                            _ => return None,
                        }
                        if self.token != "," { break; }
                        self.next()?;
                    }
                    self.take(")")?;
                    continue;
                }
                if self.token == "index" {
                    self.next()?;
                    self.take("=")?;
                    sub_index = Some(self.next()?.parse().ok()?);
                    self.take(")")?;
                    continue;
                }
                if self.token != "location" {
                    block_layout = true;
                    loop {
                        match self.next()? {
                            "std140" => packing = 1,
                            "std430" => packing = 4,
                            "shared" => packing = 2,
                            "packed" => packing = 3,
                            "row_major" => row = true,
                            "column_major" => row = false,
                            "offset" => {
                                self.take("=")?;
                                offset = Some(self.next()?.parse::<usize>().ok()?);
                            }
                            "binding" => {
                                self.take("=")?;
                                binding = Some(self.next()?.parse().ok()?);
                            }
                            _ => return None,
                        }
                        if self.token != "," { break; }
                        self.next()?;
                    }
                    self.take(")")?;
                    continue;
                }
                self.take("location")?;
                self.take("=")?;
                // Keep invalid output locations for a link error (255 means implicit).
                let location = self.next()?.parse::<u32>().ok()?;
                sub_location = Some(location);
                loc = location.min(254) as u8;
                if self.token == "," {
                    self.next()?;
                    self.take("index")?;
                    self.take("=")?;
                    output_index = Some(self.next()?.parse::<u32>().ok()?.min(2) as u8);
                }
                self.take(")")?;
            }
            if xfb != Xfb::default() && (self.token != "out" || block_layout) {
                return None;
            }
            if self.token == "subroutine" {
                if version_number < 400 || block_layout || output_index.is_some()
                    || (version_number < 430 && (sub_index.is_some() || sub_location.is_some())) {
                    return None;
                }
                self.subroutine(sub_location, sub_index)?;
                continue;
            }
            if sub_index.is_some() { return None; }
            if matches!(self.token, "readonly" | "buffer") {
                if version_number < 430 || loc != 255 || offset.is_some() { return None; }
                if self.token == "readonly" { self.next()?; }
                self.take("buffer")?;
                let name = self.next()?;
                self.interface_block(name, packing, binding, row, true)?;
                continue;
            }
            if packing == 4 { return None; }
            let kind = match self.next()? {
                "uniform" => UNIFORM,
                "attribute" if !self.frag => ATTRIB,
                "varying" => {
                    if self.frag {
                        IN
                    } else {
                        OUT
                    }
                }
                "in" => {
                    if self.frag {
                        IN
                    } else {
                        ATTRIB
                    }
                }
                "out" => {
                    if self.frag {
                        RESULT
                    } else {
                        OUT
                    }
                }
                _ => return None,
            };
            if self.token == ";" && xfb != Xfb::default() && loc == 255 {
                let defaults = &mut self.unit.output_layout;
                if defaults.buffer.zip(xfb.buffer).is_some_and(|(a, b)| a != b)
                    || defaults.stride.zip(xfb.stride).is_some_and(|(a, b)| a != b)
                    || defaults.offset.zip(xfb.offset).is_some_and(|(a, b)| a != b) {
                    return None;
                }
                defaults.buffer = xfb.buffer.or(defaults.buffer);
                defaults.stride = xfb.stride.or(defaults.stride);
                defaults.offset = xfb.offset.or(defaults.offset);
                self.next()?;
                continue;
            }
            let type_name = self.next()?;
            let counter = kind == UNIFORM && type_name == "atomic_uint";
            if offset.is_some() && !counter { return None; }
            if kind == UNIFORM && self.token == "{" && loc == 255 {
                self.interface_block(type_name, packing, binding, row, false)?;
                continue;
            }
            let t = if counter {
                if packing != 0 || row { return None; }
                vector(ATOMIC, 1)
            } else if kind == UNIFORM && type_name == "double" && version_number >= 400 {
                if block_layout { return None; }
                vector(DOUBLE, 1)
            } else {
                if block_layout { return None; }
                ty(type_name)?
            };
            if kind == RESULT {
                if t.cols != 1 || t.base > UINT {
                    return None;
                }
            } else if output_index.is_some()
                || (loc != 255 && loc >= 16)
                || (kind != UNIFORM && (t.cols != 1 || t.base != FLOAT))
            {
                return None;
            }
            if loc != 255 && !matches!(kind, ATTRIB | RESULT) {
                return None;
            }
            loop {
                let name = self.next()?;
                let array = self.token == "[";
                let mut size = 1;
                if array {
                    if !matches!(kind, UNIFORM | RESULT) || (t.base >= IMAGE && !counter) {
                        return None;
                    }
                    self.next()?;
                    size = self.next()?.parse().ok()?;
                    self.take("]")?;
                    if size == 0 || size > 128 {
                        return None;
                    }
                }
                let kind = if counter { COUNTER } else { kind };
                let index = self.unit.declare(name, kind, t, size, array, loc)?;
                if counter {
                    // Only binding zero is supported. Unused declarations still
                    // advance its implicit offset, even across declarations.
                    let binding = binding.unwrap_or(0);
                    let start = offset.unwrap_or(next_counter);
                    if binding == 0 { next_counter = start.checked_add(4 * size as usize)?; }
                    self.unit.names[index].member = Member {
                        block: binding, offset: start, stride: if size > 1 { 4 } else { 0 },
                        row_major: false, matrix_stride: 0,
                    };
                }
                self.unit.names[index].xfb = xfb;
                self.unit.names[index].output_index = output_index.unwrap_or(0);
                if self.token == "=" && kind == UNIFORM && !array {
                    self.next()?;
                    self.unit.names[index].initial = Some(self.initial(t)?);
                }
                if self.token != "," {
                    break;
                }
                if loc != 255 {
                    return None;
                }
                self.next()?;
            }
            self.take(";")?;
        }
        self.take("void")?;
        self.take("main")?;
        self.take("(")?;
        if self.token == "void" {
            self.next()?;
        }
        self.take(")")?;
        self.take("{")?;
        self.unit.main = self.unit.end;
        self.block(None, 0)?;
        let named = self.unit.symbols().iter().any(|v| v.kind == RESULT);
        // Before GLSL 1.30 the linker diagnoses mixed built-in outputs.
        let data = self.unit.writes_data();
        let single = self.unit.result != 0;
        if modern && data && single {
            return None;
        }
        (self.token.is_empty() && (named ^ (single || data))).then_some(())
    }
    fn block(&mut self, guard: Option<u16>, depth: u8) -> Option<()> {
        let start = self.unit.len;
        while self.token != "}" {
            if self.frag && self.token == "if" {
                if depth >= 16 {
                    return None;
                }
                self.next()?;
                self.take("(")?;
                let cond = self.expr(0, 0)?;
                self.take(")")?;
                if self.unit.shape(cond) != B {
                    return None;
                }
                let active = match guard {
                    Some(parent) => self.unit.push(AND, B, 0, &[parent, cond])?,
                    None => cond,
                };
                if self.token == "discard" {
                    self.discard(active)?;
                } else {
                    self.take("{")?;
                    self.block(Some(active), depth + 1)?;
                }
                continue;
            }
            if self.frag && self.token == "discard" {
                self.discard(guard?)?;
                continue;
            }
            if !self.frag && matches!(self.token, "gl_FrontColor" | "gl_TexCoord") {
                let uv = self.next()? == "gl_TexCoord";
                self.unit.builtin(if uv { "gl_TexCoord" } else { "gl_FrontColor" });
                let k = if uv {
                    self.take("[")?;
                    let k: usize = self.next()?.parse().ok()?;
                    self.take("]")?;
                    if k >= 8 {
                        return None;
                    }
                    k
                } else {
                    0
                };
                self.take("=")?;
                let id = self.expr(0, 0)?;
                if self.unit.shape(id) != V4 {
                    return None;
                }
                if uv {
                    self.unit.uv[k] = id;
                    self.unit.tex_mask |= 1 << k;
                } else {
                    self.unit.color = id;
                }
                self.take(";")?;
                continue;
            }
            if matches!(self.token, "atomicCounter" | "atomicCounterIncrement" | "atomicCounterDecrement") {
                self.atom(0)?;
                self.take(";")?;
                continue;
            }
            let mut data_slot = None;
            let dest = if let Some(t) = ty(self.token) {
                if t.base >= IMAGE {
                    return None;
                }
                self.next()?;
                let name = self.next()?;
                Some(self.unit.declare(name, LOCAL_VAR, t, 1, false, 255)?)
            } else {
                let name = self.next()?;
                if self.frag && name == "gl_FragData" {
                    data_slot = Some(self.array_index(4)?);
                    None
                } else if name
                    == if self.frag {
                        "gl_FragColor"
                    } else {
                        "gl_Position"
                    }
                {
                    if !self.frag {
                        self.unit.builtin("gl_Position");
                    }
                    None
                } else {
                    Some(self.unit.index(name)?)
                }
            };
            let mut element = 0;
            let previous = if let Some(i) = dest {
                let v = self.unit.names[i];
                if v.kind == RESULT {
                    element = self.element(v)?;
                    self.unit.outputs[i].get(element).copied().unwrap_or(0)
                } else {
                    v.assigned
                }
            } else if let Some(k) = data_slot {
                self.unit.frag_data[k]
            } else {
                self.unit.result
            };
            let multiply = self.token == "*=";
            self.take(if multiply { "*=" } else { "=" })?;
            let mut id = self.expr(0, 0)?;
            self.take(";")?;
            if multiply {
                if previous == 0 {
                    return None;
                }
                id = self.arithmetic(b'*', previous, id)?;
            }
            let t = self.unit.shape(id);
            // Locals declared inside this block cannot escape. Merge writes to
            // outer variables so subsequent reads see the correct branch value.
            if let Some(cond) = guard {
                if dest.is_none_or(|i| i < start) {
                    if previous == 0 || t.cols != 1 {
                        return None;
                    }
                    id = self.unit.push(SELECT, t, 0, &[previous, id, cond])?;
                }
            }
            if let Some(i) = dest {
                let var = &mut self.unit.names[i];
                if var.ty != t || !matches!(var.kind, LOCAL_VAR | RESULT | OUT) {
                    return None;
                }
                if var.kind == RESULT {
                    var.used = true;
                    // Larger active arrays fail at link, even if only one element is written.
                    if let Some(value) = self.unit.outputs[i].get_mut(element) {
                        *value = id;
                    }
                } else {
                    var.assigned = id;
                }
                continue;
            }
            if t != V4 {
                return None;
            }
            if let Some(k) = data_slot {
                self.unit.frag_data[k] = id;
            } else {
                self.unit.result = id;
            }
        }
        self.take("}")?;
        if guard.is_some() {
            self.unit.len = start;
        }
        Some(())
    }
    fn discard(&mut self, cond: u16) -> Option<()> {
        self.take("discard")?;
        self.take(";")?;
        self.unit.push(DISCARD, B, 0, &[cond])?;
        Some(())
    }
    fn expr(&mut self, depth: u8, min: u8) -> Option<u16> {
        if depth > 16 {
            return None;
        }
        let mut id = self.atom(depth + 1)?;
        loop {
            let a = self.unit.shape(id);
            if self.token == "." {
                if a.rows < 2 || a.cols != 1 {
                    return None;
                }
                self.next()?;
                let text = self.next()?;
                if !(1..=4).contains(&text.len()) {
                    return None;
                }
                // All lanes must use the same GLSL component set.
                let letters = [b"xyzw", b"rgba", b"stpq"]
                    .into_iter()
                    .find(|set| set.contains(&text.as_bytes()[0]))?;
                let mut mask = 0;
                for (i, c) in text.bytes().enumerate() {
                    let lane = letters.iter().position(|&x| x == c)?;
                    if lane >= a.rows as usize {
                        return None;
                    }
                    mask |= (lane as u32) << (i * 2);
                }
                id = self
                    .unit
                    .push(MASK, vector(a.base, text.len() as u8), mask, &[id])?;
                continue;
            }
            if self.token == "[" {
                self.next()?;
                let index: u32 = self.next()?.parse().ok()?;
                self.take("]")?;
                let t = if a.cols > 1 && index < a.cols as u32 {
                    vector(FLOAT, a.rows)
                } else if a.cols == 1 && a.rows > 1 && index < a.rows as u32 {
                    vector(a.base, 1)
                } else {
                    return None;
                };
                id = self.unit.push(SUBSCRIPT, t, index, &[id])?;
                continue;
            }
            let prec = match self.token {
                "&&" => 1,
                "==" | "!=" => 2,
                "<" | "<=" | ">" | ">=" => 3,
                "+" | "-" => 4,
                "*" | "/" => 5,
                _ => break,
            };
            if prec < min {
                break;
            }
            let text = self.next()?;
            let op = text.as_bytes()[0];
            let right = self.expr(depth + 1, prec + 1)?;
            let b = self.unit.shape(right);
            if text == "&&" {
                if a != B || b != B {
                    return None;
                }
                id = self.unit.push(AND, B, 0, &[id, right])?;
                continue;
            }
            if prec <= 3 {
                if a != b
                    || a.cols != 1
                    || a.base >= IMAGE
                    || (prec == 3 && (a.rows != 1 || a.base == BOOL))
                {
                    return None;
                }
                let relation = RELATIONS.iter().position(|&x| x == text)?;
                id = self.unit.push(COMPARE, B, relation as u32, &[id, right])?;
                continue;
            }
            id = self.arithmetic(op, id, right)?;
        }
        if min == 0 && self.token == "?" {
            if self.unit.shape(id) != B {
                return None;
            }
            self.next()?;
            let yes = self.expr(depth + 1, 0)?;
            self.take(":")?;
            let no = self.expr(depth + 1, 0)?;
            let t = self.unit.shape(yes);
            if t != self.unit.shape(no) || t.cols != 1 || t.base >= IMAGE {
                return None;
            }
            id = self.unit.push(SELECT, t, 0, &[no, yes, id])?;
        }
        Some(id)
    }
    fn arithmetic(&mut self, op: u8, id: u16, right: u16) -> Option<u16> {
        let a = self.unit.shape(id);
        let b = self.unit.shape(right);
        if a.base != b.base || a.base == BOOL || a.base >= IMAGE {
            return None;
        }
        let t = if op == b'*' && a.cols > 1 && a.cols == b.rows {
            Ty { cols: b.cols, ..a }
        } else if op == b'*' && b.cols > 1 && a.cols == 1 && a.rows == b.rows {
            vector(FLOAT, b.cols)
        } else if op == b'*' && a.cols == 1 && a.rows == 1 {
            b
        } else if matches!(op, b'*' | b'/')
            && b.cols == 1
            && b.rows == 1
            && (op != b'/' || a.cols == 1)
        {
            a
        } else if a == b && (a.cols == 1 || matches!(op, b'+' | b'-')) {
            a
        } else {
            return None;
        };
        self.unit.push(op, t, 0, &[id, right])
    }
    fn atom(&mut self, d: u8) -> Option<u16> {
        let word = self.next()?;
        match word {
            "(" => {
                let v = self.expr(d, 0)?;
                self.take(")")?;
                return Some(v);
            }
            "-" => {
                let v = self.expr(d, 6)?;
                let t = self.unit.shape(v);
                if !matches!(t.base, FLOAT | INT | DOUBLE) || t.cols != 1 {
                    return None;
                }
                return self.unit.push(NEG, t, 0, &[v]);
            }
            "true" | "false" => return self.unit.push(NUMBER, B, (word == "true") as u32, &[]),
            "gl_VertexID" | "gl_BaseVertex" | "gl_BaseVertexARB" | "gl_BaseInstance"
            | "gl_BaseInstanceARB" | "gl_DrawID" | "gl_DrawIDARB" | "gl_InstanceID"
            | "gl_InstanceIDARB"
                if !self.frag =>
            {
                let parameter = match word {
                    "gl_VertexID" => 0,
                    "gl_BaseVertex" | "gl_BaseVertexARB" => 1,
                    "gl_BaseInstance" | "gl_BaseInstanceARB" => 2,
                    "gl_DrawID" | "gl_DrawIDARB" => 3,
                    _ => 4,
                };
                return self.unit.push(DRAW_PARAMETER, N, parameter, &[]);
            }
            "gl_FragData" if self.frag => {
                let k = self.array_index(4)?;
                let id = self.unit.frag_data[k];
                return (id != 0).then_some(id);
            }
            "gl_Vertex" if !self.frag => return self.unit.push(POSITION, V4, 0, &[]),
            "gl_Color" => {
                if self.frag {
                    self.unit.builtin("gl_Color");
                } else {
                    self.unit.attribute_mask |= 1 << 3;
                }
                self.unit.uses_color = true;
                return self.unit.push(COLOR_IN, V4, 0, &[]);
            }
            "gl_TexCoord" if self.frag => {
                self.take("[")?;
                let k: u32 = self.next()?.parse().ok()?;
                self.take("]")?;
                if k >= 8 {
                    return None;
                }
                self.unit.builtin("gl_TexCoord");
                self.unit.tex_mask |= 1 << k;
                return self.unit.push(TEXCOORD, V4, k, &[]);
            }
            _ if !self.frag && word.starts_with("gl_MultiTexCoord") => {
                let k: u32 = word.strip_prefix("gl_MultiTexCoord")?.parse().ok()?;
                if k >= 8 {
                    return None;
                }
                self.unit.attribute_mask |= 1 << (8 + k);
                return self.unit.push(TEXCOORD, V4, k, &[]);
            }
            "ftransform" if !self.frag => {
                self.take("(")?;
                self.take(")")?;
                let m = self.unit.push(TRANSFORM, ty("mat4")?, 0, &[])?;
                let p = self.unit.push(POSITION, V4, 0, &[])?;
                return self.unit.push(b'*', V4, 0, &[m, p]);
            }
            "gl_ModelViewProjectionMatrix" if !self.frag => {
                return self.unit.push(TRANSFORM, ty("mat4")?, 0, &[])
            }
            _ => (),
        }
        if word.starts_with(|x: char| x.is_ascii_digit() || x == '.') {
            if !word.contains(['.', 'e', 'E']) {
                return self
                    .unit
                    .push(NUMBER, N, word.parse::<i32>().ok()? as u32, &[]);
            }
            let x: f32 = word.parse().ok()?;
            if !x.is_finite() {
                return None;
            }
            return self.unit.push(NUMBER, F, x.to_bits(), &[]);
        }
        if matches!(word, "atomicCounter" | "atomicCounterIncrement" | "atomicCounterDecrement") {
            self.take("(")?;
            let name = self.next()?;
            let i = self.unit.index(name)?;
            let v = self.unit.names[i];
            if v.kind != COUNTER { return None; }
            let element = self.element(v)?;
            self.take(")")?;
            self.unit.names[i].used = true;
            let op = match word { "atomicCounterIncrement" => 1, "atomicCounterDecrement" => 2, _ => 0 };
            return self.unit.push(COUNTER_CALL, vector(UINT, 1),
                i as u32 | ((element as u32) << 8) | (op << 16), &[]);
        }
        if self.token == "(" {
            if let Some(i) = self.unit.index(word) {
                if self.unit.names[i].kind == SUB_UNIFORM {
                    return self.subroutine_call(i, d);
                }
            }
            self.next()?;
            let mut args = [0; 4];
            let mut len = 0;
            loop {
                *args.get_mut(len)? = self.expr(d, 0)?;
                len += 1;
                if self.token != "," {
                    break;
                }
                self.next()?;
            }
            self.take(")")?;
            let args = &args[..len];
            let first = self.unit.shape(args[0]);
            let same = |i: usize| self.unit.shape(args[i]) == first;
            let (op, t) = match word {
                "texture" | "textureCube"
                    if self.frag
                        && len == 2
                        && first.base == CUBE_MAP
                        && self.unit.shape(args[1]) == vector(FLOAT, 3) =>
                {
                    (SAMPLE, V4)
                }
                "texture" | "texture2D"
                    if self.frag
                        && len == 2
                        && first.base == IMAGE
                        && self.unit.shape(args[1]) == vector(FLOAT, 2) =>
                {
                    (SAMPLE, V4)
                }
                "dot"
                    if len == 2
                        && same(1)
                        && first.base == FLOAT
                        && first.cols == 1
                        && first.rows >= 2 =>
                {
                    (DOT, F)
                }
                "normalize"
                    if len == 1 && first.base == FLOAT && first.cols == 1 && first.rows >= 2 =>
                {
                    (NORM, first)
                }
                "mix" | "clamp"
                    if len == 3
                        && first.base == FLOAT
                        && first.cols == 1
                        && same(1)
                        && (same(2) || word == "mix" && self.unit.shape(args[2]) == F) =>
                {
                    (if word == "mix" { MIX } else { CLAMP }, first)
                }
                _ => {
                    let t = ty(word)?;
                    if t.base >= IMAGE || t.cols > 1 || first.base >= IMAGE {
                        return None;
                    }
                    let mut sum = 0;
                    for &arg in args {
                        let v = self.unit.shape(arg);
                        if v.cols != 1
                            || v.base >= IMAGE
                            || v.base != t.base
                                && (v.rows > 1 || t.base == BOOL || (v.base == BOOL && t.rows != 1))
                        {
                            return None;
                        }
                        sum += v.rows;
                    }
                    if sum != t.rows && sum != 1 {
                        return None;
                    }
                    (MAKE, t)
                }
            };
            return self.unit.push(op, t, 0, args);
        }
        let mut block_element = 0;
        let i = if let Some(b) = self.unit.blocks[..self.unit.block_count].iter()
            .find(|b| b.instance[0] != 0 && short(&b.instance) == word.as_bytes()).copied() {
            if b.array { block_element = self.array_index(b.count)?; }
            self.take(".")?;
            let field = self.next()?.as_bytes();
            let start = short(&b.name).len() + 1;
            (b.first..b.first + b.members).find(|&k| &short(&self.unit.names[k].name)[start..] == field)?
        } else { self.unit.index(word)? };
        let v = self.unit.names[i];
        if matches!(v.kind, COUNTER | SIGNATURE | IMPLEMENTATION | SUB_UNIFORM) { return None; }
        let element = self.element(v)?;
        if v.kind == RESULT {
            let id = *self.unit.outputs[i].get(element)?;
            return (id != 0).then_some(id);
        }
        if matches!(v.kind, OUT | LOCAL_VAR) {
            return (v.assigned != 0).then_some(v.assigned);
        }
        self.unit.names[i].used = true;
        self.unit.push(READ, v.ty, i as u32 | ((element as u32) << 8) | ((block_element as u32) << 16), &[])
    }
    fn element(&mut self, v: Symbol) -> Option<usize> {
        if !v.array {
            return Some(0);
        }
        self.array_index(v.size as usize)
    }
    fn array_index(&mut self, size: usize) -> Option<usize> {
        self.take("[")?;
        let k = self.next()?.parse::<usize>().ok()?;
        self.take("]")?;
        (k < size).then_some(k)
    }
}
pub fn compile(unit: &mut Unit, source: &[u8], frag: bool) -> Result<(), usize> {
    if !source.is_ascii() {
        return Err(0);
    }
    let mut p = Parser {
        rest: core::str::from_utf8(source).unwrap(),
        token: "",
        unit,
        frag,
    };
    p.parse().ok_or_else(|| source.len() - p.rest.len())
}

// Upload has already checked instruction lengths and normalized byte order.
fn instructions(words: &[u32]) -> impl Iterator<Item = (u16, &[u32])> {
    let mut rest = &words[5..];
    core::iter::from_fn(move || {
        let header = *rest.first()?;
        let (ins, tail) = rest.split_at((header >> 16) as usize);
        rest = tail;
        Some((header as u16, &ins[1..]))
    })
}

// Entry and SpecId errors are GL errors. Translation failures below instead
// leave an unspecialized shader with a compile log, eligible for another try.
pub fn spirv_entry<'a>(
    words: &'a [u32], name: &[u8], fragment: bool, indices: &[u32],
) -> Result<(u32, &'a [u32]), u32> {
    let mut error = super::VALUE;
    let mut entry = None;
    for (op, args) in instructions(words) {
        if op != 15 || args.len() < 3 { continue; }
        let text = &args[2..];
        if !text.iter().flat_map(|x| x.to_le_bytes()).take_while(|&b| b != 0)
            .eq(name.iter().copied()) { continue; }
        error = super::OP;
        if args[0] == if fragment { 4 } else { 0 } {
            entry = Some((args[1], text.get(name.len()/4 + 1..).unwrap_or_default()));
            break;
        }
    }
    let entry = entry.ok_or(error)?;
    for &index in indices {
        let known = instructions(words).any(|(op, args)| {
            matches!((op, args), (71, [id, 1, key]) if *key == index
                && instructions(words).any(|(kind, data)|
                    matches!(kind, 48..=50) && data.get(1) == Some(id)))
        });
        if !known { return Err(super::VALUE); }
    }
    Ok(entry)
}

pub fn specialize(
    unit: &mut Unit, words: &[u32], entry: (u32, &[u32]), fragment: bool,
    indices: &[u32], values: &[u32],
) -> Result<(), &'static [u8]> {
    if instructions(words).any(|(op, args)| op == 59 && args.get(2) == Some(&9)) {
        return Err(b"ERROR: SPIR-V: push constants are not OpenGL's\n");
    }
    lower_spirv(unit, words, entry, fragment, indices, values)
        .ok_or(b"ERROR: SPIR-V: unsupported or invalid shader instruction\n")
}

// Lower a single straight-line entry directly into the same typed operations
// as the source compiler. No source text is installed on a binary shader.
fn lower_spirv(
    unit: &mut Unit, words: &[u32], (function, interface): (u32, &[u32]), fragment: bool,
    indices: &[u32], values: &[u32],
) -> Option<()> {
    const IDS: usize = 1024;
    #[derive(Clone, Copy)]
    enum Item {
        Empty, Type(Ty), Pointer(u32, Ty), Variable(usize), Position, Value(u16),
    }
    use Item::*;
    let mut ids = [Empty; IDS];
    let mut decorations = [None; IDS];
    let mut inside = false;
    let mut selected = false;
    let mut block = false;
    let mut returned = false;
    let mut output = false;
    unit.end = 1;
    unit.main = 1;
    for (op, args) in instructions(words) {
        if op == 54 { // OpFunction
            inside = true;
            selected = *args.get(1)? == function;
            continue;
        }
        if op == 56 {
            if selected { return (returned && output).then_some(()); }
            inside = false;
            continue;
        }
        if inside && !selected { continue; }
        if matches!(op, 0 | 2..=8 | 317 | 330) { continue; } // Debug records
        if returned { return None; }
        let get = |id: &u32| ids.get(*id as usize).copied();
        let ty = |id| if let Type(t) = get(id)? { Some(t) } else { None };
        let value = |id| if let Value(v) = get(id)? { Some(v) } else { None };
        let (id, item) = match (op, args) {
            (11 | 14 | 15 | 19 | 33, _) | (17, [1]) => continue,
            (16, [id, mode]) if *id != function || *mode == 8 => continue,
            (71, [id, kind @ (1 | 11 | 30), n]) => {
                let slot = decorations.get_mut(*id as usize)?;
                if slot.replace((*kind, *n)).is_some() { return None; }
                continue;
            }
            (22, [id, 32]) => (id, Type(F)),
            (23, [id, scalar, n @ 2..=4]) if ty(scalar)? == F =>
                (id, Type(vector(FLOAT, *n as u8))),
            (32, [id, storage, base]) => (id, Pointer(*storage, ty(base)?)),
            (43 | 50, [base, id, bits]) if ty(base)? == F => {
                let mut literal = *bits;
                if op == 50 {
                    if let Some((1, key)) = *decorations.get(*id as usize)? {
                        if let Some(i) = indices.iter().rposition(|&x| x == key) {
                            literal = values[i];
                        }
                    }
                }
                if !f32::from_bits(literal).is_finite() { return None; }
                (id, Value(unit.push(NUMBER, F, literal, &[])?))
            }
            (44 | 51 | 80, [base, id, components @ ..]) => {
                let t = ty(base)?;
                let mut parts = [0; 4];
                if t.rows as usize != components.len() { return None; }
                for (slot, part) in parts.iter_mut().zip(components) {
                    *slot = value(part)?;
                    if unit.shape(*slot) != F { return None; }
                }
                (id, Value(unit.push(MAKE, t, 0, &parts[..components.len()])?))
            }
            (59, [pointer, id, storage]) if !inside => {
                if matches!(storage, 1 | 3) && !interface.contains(id) { continue; }
                let Pointer(class, t) = get(pointer)? else { return None };
                if class != *storage { return None; }
                match (*storage, *decorations.get(*id as usize)?) {
                    (3, Some((11, 0))) if !fragment && t == V4 => (id, Position),
                    (class, Some((30, loc))) => {
                        let (kind, prefix, suffix, location): (_, &[u8], &[u8], _) =
                            match (class, fragment) {
                                (0, _) => (UNIFORM, b"_l", b"", 255),
                                (1, false) if loc < 16 => (ATTRIB, b"_a", b"", loc as u8),
                                (3, true) if loc < 4 => (RESULT, b"_f", b"i0", loc as u8),
                                _ => return None,
                            };
                        let mut name = [0; 16];
                        let n = super::diagnostic(&mut name, prefix, loc as usize, suffix);
                        let symbol = unit.declare(core::str::from_utf8(&name[..n]).ok()?,
                            kind, t, 1, false, location)?;
                        (id, Variable(symbol))
                    }
                    _ => return None,
                }
            }
            (248, [_]) if selected && !block => { block = true; continue; }
            (61, [base, id, pointer]) if block => {
                let Variable(i) = get(pointer)? else { return None };
                let symbol = &mut unit.names[i];
                let t = ty(base)?;
                if !matches!(symbol.kind, ATTRIB | UNIFORM) || symbol.ty != t { return None; }
                symbol.used = true;
                (id, Value(unit.push(READ, t, i as u32, &[])?))
            }
            (129 | 131 | 133 | 136 | 142, [base, id, left, right]) if block => {
                let (a, b, t) = (value(left)?, value(right)?, ty(base)?);
                if unit.shape(a) != t || unit.shape(b) != (if op == 142 { F } else { t }) {
                    return None;
                }
                let math = match op { 129 => b'+', 131 => b'-', 136 => b'/', _ => b'*' };
                (id, Value(unit.push(math, t, 0, &[a, b])?))
            }
            (62, [pointer, src]) if block => {
                let v = value(src)?;
                match get(pointer)? {
                    Position if unit.shape(v) == V4 => {
                        unit.builtin("gl_Position");
                        unit.result = v;
                    }
                    Variable(i) if unit.names[i].kind == RESULT && unit.names[i].ty == unit.shape(v) => {
                        unit.names[i].used = true;
                        unit.outputs[i][0] = v;
                    }
                    _ => return None,
                }
                output = true;
                continue;
            }
            (253, []) if block => { returned = true; continue; }
            _ => return None,
        };
        let slot = ids.get_mut(*id as usize)?;
        if *id == 0 || !matches!(slot, Empty) { return None; }
        *slot = item;
    }
    None
}
