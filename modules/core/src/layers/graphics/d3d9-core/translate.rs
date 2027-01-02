/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Two passes over immutable shader words. Collect the interface and local
// definitions before emitting code so indexed reads also see DEF overrides.
use crate::bytecode::{Decoder, Instruction, Operand, Version};
use core::fmt::{self, Write};
use core::ptr::{addr_of, addr_of_mut};

const WORDS: usize = 65536;
const BYTES: usize = 512 * 1024;
static mut INPUT: [u32; WORDS] = [0; WORDS];
static mut OUTPUT: [u8; BYTES] = [0; BYTES];
static mut META: [u32; 72] = [0; 72];

#[derive(Clone, Copy, Debug)]
#[repr(i32)]
enum Error {
    Decode = 1,
    Version,
    Opcode,
    Operand,
    Register,
    Declaration,
    Control,
    Limit,
    MissingOutput,
    Layout,
}
type Result<T = ()> = core::result::Result<T, Error>;
impl From<fmt::Error> for Error {
    fn from(_: fmt::Error) -> Self {
        Error::Limit
    }
}
impl From<crate::bytecode::Error> for Error {
    fn from(_: crate::bytecode::Error) -> Self {
        Error::Decode
    }
}

const LOW: usize = crate::stages::LOW;

pub struct Text<'a> {
    data: &'a mut [u8],
    len: usize,
}
impl Write for Text<'_> {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        let end = self.len + s.len();
        self.data
            .get_mut(self.len..end)
            .ok_or(fmt::Error)?
            .copy_from_slice(s.as_bytes());
        self.len = end;
        Ok(())
    }
}
const LANES: [char; 4] = ['x', 'y', 'z', 'w'];
fn kind(op: Operand) -> usize {
    (op.register >> 27) as usize
}
fn index(op: Operand) -> usize {
    ((op.register >> 16) & 2047) as usize
}
fn relative(op: Operand) -> bool {
    op.register & 4096 != 0
}
// The high nibble of the unpacked destination modifiers is a signed
// power of two. PS 1.4 adds x8, d8 and d4 to the earlier arithmetic shifts.
fn result_scale(i: &Instruction, v: Version) -> Result<Option<&'static str>> {
    let shift = (i.dest.register >> 8) & 15;
    if shift == 0 {
        return Ok(None);
    }
    if !v.pixel || v.major != 1 || !matches!(i.token & 65535, 1..=5 | 8 | 9 | 18 | 80 | 88 | 89) {
        return Err(Error::Operand);
    }
    Ok(Some(match shift {
        1 => "2.0",
        2 => "4.0",
        3 if v.minor == 4 => "8.0",
        13 if v.minor == 4 => "0.125",
        14 if v.minor == 4 => "0.25",
        15 => "0.5",
        _ => return Err(Error::Operand),
    }))
}
fn lane(swizzle: u32, i: usize) -> char {
    LANES[((swizzle >> (i * 2)) & 3) as usize]
}
fn arity(op: u32) -> Result<u8> {
    Ok(match op {
        0 | 28 | 29 | 31 | 39 | 42..=44 | 47 | 48 | 65 | 81 | 87 => 0,
        1 | 6 | 7 | 14..=16 | 19 | 35 | 36 | 38 | 40 | 46 | 64 | 71 | 73 | 78 | 79 | 84..=86
        | 91 | 92 | 96 | 25 | 30 => 1,
        2
        | 3
        | 5
        | 8
        | 9
        | 10
        | 11
        | 12
        | 13
        | 17
        | 20..=24
        | 26
        | 27
        | 32
        | 33
        | 41
        | 45
        | 66..=70
        | 72
        | 74
        | 77
        | 82
        | 83
        | 89
        | 94
        | 95 => 2,
        4 | 18 | 34 | 37 | 76 | 80 | 88 | 90 => 3,
        93 => 4,
        _ => return Err(Error::Opcode),
    })
}
fn samples_texture(opcode: u32) -> bool {
    matches!(opcode, 66..=70 | 72 | 74 | 76 | 77 | 82 | 83 | 93 | 95)
}
fn rows(opcode: u32) -> usize {
    match opcode {
        20 | 22 => 4,
        21 | 23 => 3,
        24 => 2,
        _ => 1,
    }
}
/// Where a varying lies between the two stages, by its semantic alone: each stage is translated
/// without the other. The common ones have a place of their own. The rest share the few there are:
/// two of one shader at one place are refused (`link`), where no shader has more than twelve.
fn location(semantic: u32) -> Result<u32> {
    let n = semantic >> 8;
    Ok(match semantic & 255 {
        10 if n <= 1 => n,
        10 => 12 + (n - 2) % 14,
        5 if n < 8 => 2 + n,
        5 if n < 10 => 14 + n - 8,
        5 => 22 + (n - 10) % 6,
        11 if n == 0 => 10,
        4 if n == 0 => 11,
        usage => {
            let at = [1, 2, 3, 6, 7, 12, 13, 0, 8, 9].iter().position(|&x| x == usage);
            12 + at.ok_or(Error::Declaration)? as u32 * 2 + n.min(1)
        }
    })
}
const NONE: u32 = u32::MAX;
const POSITION: u32 = 32;
const DEPTH: u32 = 33;
#[derive(Clone, Copy, Default)]
struct Link {
    kind: usize,
    index: usize,
    location: u32,
    // The register it is a part of: `index`, but for a second semantic of one (`Info::more`).
    of: usize,
}
struct Info {
    version: Version,
    // Semantic by vertex input and output register.
    input: [u32; 16],
    input_order: [u32; 16],
    attributes: [[u32; 2]; 16],
    inputs: u32,
    out: [u32; 16],
    // The further semantics of a register two or more share, of model 3: the register, the
    // semantic and the lanes it names.
    more: [(usize, u32, u32); 8],
    shared: usize,
    // Inputs or outputs of model 3 are named by an index that is known as the shader runs.
    indexed_in: bool,
    indexed_out: bool,
    // The subroutines: a label's number, and where its first instruction is.
    labels: [(usize, usize); 64],
    labelled: usize,
    // The temporary the first of a co-issued pair writes, and where: the second reads it as it was.
    held: Option<(usize, usize)>,
    // One of them, or the program, is left from inside a block. Each is then a loop that goes round
    // once, which a `ret` breaks: out of the loops in it too, by a word of its own (`gone`).
    left_early: bool,
    texcoords: u32,
    temp: u32,
    colors: u32,
    rasters: u32,
    varyings: u32,
    color_out: u32,
    depth: bool,
    sampler: [u32; 16],
    explicit_lod: u32,
    fog: bool,
    style: [u32; 16],
    sampler_list: [usize; 16],
    samples: usize,
    definitions: [bool; 2048],
    software_only: bool,
    int_defs: [bool; 16],
    bool_defs: [bool; 16],
    ints: usize,
    bools: usize,
    predicate: bool,
    bumps: usize,
    highest: usize,
    dynamic: bool,
    // Whether it reads registers past the hardware's: they are a block of their own (`high`).
    beyond: bool,
    links: [Link; 16],
    linked: usize,
    opcodes: [u32; 4],
    instructions: u32,
    layout: u32,
    points: u32,
}
impl Info {
    fn new(version: Version, layout: u32) -> Self {
        Self {
            version,
            input: [NONE; 16],
            input_order: [0; 16],
            attributes: [[0, 255]; 16],
            inputs: 0,
            out: [NONE; 16],
            more: [(0, 0, 0); 8],
            shared: 0,
            indexed_in: false,
            indexed_out: false,
            labels: [(0, 0); 64],
            labelled: 0,
            held: None,
            left_early: false,
            texcoords: 0,
            temp: 0,
            colors: 0,
            rasters: 0,
            varyings: 0,
            color_out: 0,
            depth: false,
            sampler: [0; 16],
            explicit_lod: 0,
            fog: false,
            style: [0; 16],
            sampler_list: [0; 16],
            samples: 0,
            definitions: [false; 2048],
            software_only: false,
            int_defs: [false; 16],
            bool_defs: [false; 16],
            ints: 0,
            bools: 0,
            predicate: false,
            bumps: 0,
            highest: 0,
            dynamic: false,
            beyond: false,
            links: [Link::default(); 16],
            linked: 0,
            opcodes: [0; 4],
            instructions: 0,
            layout,
            points: 0,
        }
    }
    fn registers(&self) -> usize {
        if self.version.pixel {
            224
        } else if self.version.minor == 255 {
            crate::stages::VS_LIMIT
        } else if self.version.major >= 2 {
            crate::stages::vertex_limit()
        } else {
            256
        }
    }
    fn declaration(&mut self, i: &Instruction) -> Result {
        let d = i.dest;
        let n = index(d);
        let value = i.declaration;
        // Full f32 arithmetic is valid for partial-precision declarations.
        if relative(d)
            || n >= 16
            || d.register & 15 == 0
            || (d.register & 0xff0) & !0x60 != 0
            || value & 255 > 13
        {
            return Err(Error::Declaration);
        }
        match kind(d) {
            1 | 6 if self.version.major == 3
                && self.version.pixel == (kind(d) == 1)
                && (if self.version.pixel { self.input[n] } else { self.out[n] }) != NONE =>
            {
                *self.more.get_mut(self.shared).ok_or(Error::Declaration)? = (n, value, d.register & 15);
                self.shared += 1;
            }
            1 if self.input[n] == NONE
                && (!self.version.pixel || self.version.major == 3 || n < 2) =>
            {
                self.input_order[n] = self.inputs;
                self.inputs += 1;
                self.input[n] = value;
            }
            3 if self.version.pixel && self.version.major <= 2 && n < 8 => {
                if self.texcoords & (1 << n) != 0 {
                    return Err(Error::Declaration);
                }
                self.texcoords |= 1 << n;
            }
            6 if !self.version.pixel && self.version.major == 3 && self.out[n] == NONE => {
                self.out[n] = value;
            }
            10 if self.sampler[n] == 0
                && (self.version.pixel || (self.version.major == 3 && n < 4))
                && (2..=4).contains(&(value & 255)) =>
            {
                self.sampler[n] = value & 255;
                self.sampler_list[self.samples] = n;
                self.samples += 1;
            }
            17 if self.version.pixel && n < 2 => {}
            _ => return Err(Error::Declaration),
        }
        Ok(())
    }
    fn read_predicate(&mut self, p: Operand) -> Result {
        if kind(p) != 19
            || index(p) != 0
            || relative(p)
            || !matches!((p.register >> 8) & 15, 0 | 13)
        {
            return Err(Error::Operand);
        }
        self.predicate = true;
        Ok(())
    }
    fn inspect(&mut self, i: &Instruction) -> Result {
        let opcode = i.token & 65535;
        let ctl = (i.token >> 16) & 255;
        let one = matches!(opcode, 34 | 37) && self.version.major >= 3 && i.count == 1;
        if i.token & (1 << 28) != 0 {
            if !i.has_dest || matches!(opcode, 31 | 47 | 48 | 81 | 87 | 94) {
                return Err(Error::Opcode);
            }
            self.read_predicate(i.predicate)?;
        }
        if i.token & 0xe0000000 != 0 || (!one && i.count != arity(opcode)?) {
            return Err(Error::Opcode);
        }
        let valid_control = match opcode {
            41 | 45 | 94 => (1..=6).contains(&ctl),
            66 => ctl <= 2,
            _ => ctl == 0,
        };
        if !valid_control {
            return Err(Error::Control);
        }
        self.opcodes[opcode as usize / 32] |= 1 << (opcode % 32);
        self.instructions += 1;
        let p = self.version.pixel;
        let d = i.dest;
        let n = index(d);
        if matches!(opcode, 64 | 67..=74 | 76 | 77 | 82..=87 | 89)
            && (!p || self.version.major != 1)
        {
            return Err(Error::Opcode);
        }
        // Vertex texture fetch has no implicit derivatives. Only VS 3.0
        // TEXLDL supplies the explicit LOD required by the vertex stage.
        if !p && samples_texture(opcode) && (opcode != 95 || self.version.major != 3) {
            return Err(Error::Opcode);
        }
        result_scale(i, self.version)?;
        if opcode == 87 {
            if self.version.minor != 4 || kind(d) != 0 || n != 5 || relative(d) {
                return Err(Error::Operand);
            }
            self.depth = true;
            self.temp |= 1 << 5;
            return Ok(());
        }
        if opcode == 31 {
            return self.declaration(i);
        }
        if opcode == 47 {
            if relative(d)
                || kind(d) != 14
                || n >= 16
                || self.bool_defs[n]
                || i.literal_count != 1
                || !matches!(d.register & 0xfff, 1 | 15)
            {
                return Err(Error::Operand);
            }
            self.bool_defs[n] = true;
            return Ok(());
        }
        if opcode == 81 || opcode == 48 {
            if relative(d) || i.literal_count != 4 || d.register & 0xfff != 15 {
                return Err(Error::Operand);
            }
            match (opcode, kind(d)) {
                (81, 2) if n < self.registers() && !self.definitions[n] => {
                    self.software_only |= n >= 256;
                    self.definitions[n] = true
                }
                (48, 7) if n < 16 && !self.int_defs[n] => self.int_defs[n] = true,
                _ => return Err(Error::Register),
            }
            return Ok(());
        }
        if i.has_dest {
            if d.register & 0xc0 != 0 || d.register & 15 == 0 {
                return Err(Error::Operand);
            }
            if relative(d) {
                if p || self.version.major != 3 || kind(d) != 6 || !by_index(d, p) {
                    return Err(Error::Operand);
                }
                self.indexed_out = true;
            }
            if (opcode == 65 && (!p || !matches!(kind(d), 0 | 3)))
                || (opcode == 46 && (p || kind(d) != 3))
            {
                return Err(Error::Opcode);
            }
            if opcode == 94 && (kind(d) != 19 || d.register & 48 != 0) {
                return Err(Error::Operand);
            }
            match kind(d) {
                19 if opcode == 94 && n == 0 => self.predicate = true,
                0 if n < 32 => self.temp |= 1 << n,
                3 if !p && n == 0 && opcode == 46 => {}
                3 if p && matches!(opcode, 65 | 71 | 73 | 84) && n < 8
                    && self.texcoords & (1 << n) != 0 => {}
                6 if relative(d) => {
                    for (at, &out) in self.out.iter().enumerate() {
                        self.varyings |= u32::from(out != NONE) << at;
                    }
                }
                4 if !p && self.version.major <= 2 && n < 3 => self.rasters |= 1 << n,
                5 if !p && self.version.major <= 2 && n < 2 => self.colors |= 1 << n,
                6 if !p && n < 16 => self.varyings |= 1 << n,
                8 if p && n < 4 => self.color_out |= 1 << n,
                9 if p && n == 0 => self.depth = true,
                _ => return Err(Error::Register),
            }
        }
        if matches!(opcode, 91..=93 | 66 | 65) && !p {
            return Err(Error::Opcode);
        }
        if samples_texture(opcode) && kind(i.sources[1]) != 10 {
            return Err(Error::Operand);
        }
        if opcode == 27
            && (kind(i.sources[0]) != 15
                || index(i.sources[0]) != 0
                || kind(i.sources[1]) != 7
                || i.sources
                    .iter()
                    .take(2)
                    .any(|s| !matches!(s.register & 4095, 0 | 228)))
        {
            return Err(Error::Operand);
        }
        if matches!(opcode, 25 | 26 | 30) && (kind(i.sources[0]) != 18 || relative(i.sources[0])) {
            return Err(Error::Operand);
        }
        if matches!(opcode, 25 | 30) {
            return Ok(());
        }
        let asked = i.sources[usize::from(opcode == 26)];
        if opcode == 96 || (matches!(opcode, 26 | 40) && kind(asked) == 19) {
            return self.read_predicate(asked);
        }
        if matches!(opcode, 26 | 40) {
            let b = asked;
            if relative(b)
                || kind(b) != 14
                || index(b) >= 16
                || !matches!((b.register >> 8) & 15, 0 | 13)
            {
                return Err(Error::Operand);
            }
            if !self.bool_defs[index(b)] {
                self.bools = self.bools.max(index(b) / 4 + 1);
            }
            return Ok(());
        }
        if opcode == 38
            && (kind(i.sources[0]) != 7 || !matches!(i.sources[0].register & 4095, 0 | 228))
        {
            return Err(Error::Operand);
        }
        if rows(opcode) > 1 && kind(i.sources[1]) != 2 {
            return Err(Error::Operand);
        }
        for (j, &s) in i.sources[..i.count as usize].iter().enumerate() {
            let index = index(s);
            match (s.register >> 8) & 15 {
                0 | 1 | 11 | 12 => {}
                2..=8 if p && self.version.major == 1 => {}
                9 | 10 if self.version.major == 1 && matches!(opcode, 64 | 66) => {}
                _ => return Err(Error::Operand),
            }
            if relative(s) {
                if !by_index(s, p) || !(kind(s) == 2 || kind(s) == 1 && self.version.major == 3) {
                    return Err(Error::Operand);
                }
            }
            if relative(s) && kind(s) == 1 {
                self.indexed_in = true;
                continue;
            }
            if relative(s) {
                self.dynamic = true;
                // Relative reads are legal in either mode and see zeros beyond the hardware bank
                // until SWVP is enabled, and there past what was ever written (`loadC`).
                self.highest = self.highest.max(if p { self.registers() } else { LOW });
                self.beyond |= !p && crate::stages::vertex_limit() > LOW;
            }
            match kind(s) {
                0 if index < 32 => self.temp |= 1 << index,
                1 if index < 16 && self.input[index] != NONE => {}
                2 => {
                    let end = index + if j == 1 { rows(opcode) } else { 1 };
                    if end > self.registers() || (index < 256 && end > 256 && !relative(s)) {
                        return Err(Error::Register);
                    }
                    self.software_only |= index >= 256 && !relative(s);
                    for k in index..end {
                        if !self.definitions[k] && k < LOW {
                            self.highest = self.highest.max(k + 1);
                        } else if !self.definitions[k] && !p {
                            self.beyond = true;
                        }
                    }
                }
                3 if p && index < 8 && self.texcoords & (1 << index) != 0 => {}
                7 if index < 16 && matches!(opcode, 27 | 38) => {
                    if !self.int_defs[index] {
                        self.ints = self.ints.max(index + 1);
                    }
                }
                15 if opcode == 27 && j == 0 => {}
                10 if index < 16
                    && self.sampler[index] != 0
                    && j == 1
                    && samples_texture(opcode)
                    && (s.register & 4095 == 228
                        || self.version.major >= 2 && s.register & 0xf00 == 0) =>
                {
                    if opcode == 95 {
                        self.explicit_lod |= 1 << index;
                    }
                }
                17 if p && index < 2 => {}
                _ => return Err(Error::Register),
            }
        }
        Ok(())
    }
    fn link(&mut self, k: usize, n: usize, location: u32) -> Result {
        if self.linked == 16
            || self.links[..self.linked]
                .iter()
                .any(|l| l.location == location)
        {
            return Err(Error::Declaration);
        }
        self.links[self.linked] = Link {
            kind: k,
            index: n,
            location,
            of: n,
        };
        self.linked += 1;
        Ok(())
    }
    fn interface(&mut self) -> Result {
        if self.version.pixel {
            for n in 0..4 {
                if self.color_out & (1 << n) != 0 {
                    self.link(8, n, n as u32)?;
                }
            }
            if self.depth {
                self.link(9, 0, DEPTH)?;
            }
            if self.linked == 0 {
                return Err(Error::MissingOutput);
            }
        } else {
            if self.version.major <= 2 {
                for n in 0..3 {
                    if self.rasters & (1 << n) != 0 {
                        self.link(4, n, [POSITION, 10, 11][n])?;
                    }
                    if self.colors & (1 << n) != 0 {
                        self.link(5, n, n as u32)?;
                    }
                }
            }
            for n in 0..16 {
                if self.varyings & (1 << n) != 0 {
                    let sem = self.out[n];
                    let loc = if self.version.major <= 2 {
                        if n >= 8 {
                            return Err(Error::Declaration);
                        }
                        n as u32 + 2
                    } else if sem == 0 {
                        POSITION
                    } else {
                        location(sem)?
                    };
                    self.link(6, n, loc)?;
                }
            }
            for at in 0..self.shared {
                let (n, sem, _) = self.more[at];
                if self.varyings & (1 << n) != 0 {
                    self.link(6, 16 + at, if sem == 0 { POSITION } else { location(sem)? })?;
                    self.links[self.linked - 1].of = n;
                }
            }
            if !self.links[..self.linked]
                .iter()
                .any(|l| l.location == POSITION)
            {
                return Err(Error::MissingOutput);
            }
        }
        Ok(())
    }
}
/// Whether an operand's index is one a program may add: a lane of a0, a vertex shader's, or aL.
fn by_index(s: Operand, pixel: bool) -> bool {
    let r = s.relative;
    let addr = !pixel && r >> 27 == 3 && matches!(r & 255, 0 | 85 | 170 | 255);
    let counter = r >> 27 == 15 && matches!(r & 255, 0 | 228);
    r & 0x07ff0f00 == 0 && (addr || counter)
}
fn by(text: &mut Text, s: Operand) -> Result {
    if s.relative >> 27 == 15 {
        text.write_str("aL")?;
    } else {
        write!(text, "i32(addr.{})", lane(s.relative, 0))?;
    }
    Ok(())
}
fn source(text: &mut Text, info: &Info, s: Operand, plus: usize) -> Result {
    // _dz and _dw of ps_1_4's texld and texcrd: x and y over the swizzled z or w, 1.0 over none.
    // The components left are undefined there.
    if let over @ (9 | 10) = (s.register >> 8) & 15 {
        let whole = Operand { register: s.register & !0xf00, ..s };
        let over = if over == 9 { ".z" } else { ".w" };
        for (before, after) in [
            ("vec4f(select(", ".xy/"),
            ("", over),
            (",vec2f(1.0),", over),
        ] {
            text.write_str(before)?;
            source(text, info, whole, plus)?;
            text.write_str(after)?;
        }
        return Ok(text.write_str("==0.0),0.0,1.0)")?);
    }
    let n = index(s) + plus;
    // Wrap the entire swizzled read, including any PS 1.x constant clamp.
    let (prefix, suffix) = match (s.register >> 8) & 15 {
        0 => ("", ""),
        1 => ("(-", ")"),
        2 => ("(", "-vec4f(0.5))"),
        3 => ("(vec4f(0.5)-", ")"),
        4 => ("(", "*2.0-vec4f(1.0))"),
        5 => ("(vec4f(1.0)-", "*2.0)"),
        6 => ("(vec4f(1.0)-", ")"),
        7 => ("(", "*2.0)"),
        8 => ("(", "*(-2.0))"),
        11 => ("abs(", ")"),
        12 => ("(-abs(", "))"),
        _ => return Err(Error::Operand),
    };
    text.write_str(prefix)?;
    match kind(s) {
        0 => match info.held {
            Some((written, at)) if written == n => write!(text, "held{at}")?,
            _ => write!(text, "r{n}")?,
        },
        1 if relative(s) => {
            write!(text, "ins[clamp({n}+")?;
            by(text, s)?;
            text.write_str(",0,15)]")?;
        }
        1 => write!(text, "v{n}")?,
        2 if relative(s) => {
            write!(text, "loadC({n}+")?;
            by(text, s)?;
            text.write_char(')')?;
        }
        2 if info.version.pixel && info.version.major == 1 => {
            if info.definitions[n] {
                write!(text, "clamp(def{n}(),vec4f(-1),vec4f(1))")?;
            } else {
                write!(text, "clamp(bank.c[{n}],vec4f(-1),vec4f(1))")?;
            }
        }
        2 if info.definitions[n] => write!(text, "def{n}()")?,
        2 if n >= LOW => write!(text, "highC({n})")?,
        2 => write!(text, "bank.c[{n}]")?,
        3 => write!(text, "arg.t{n}")?,
        17 if n == 0 => text.write_str("vec4f(arg.pos.xy-vec2f(0.5),0.0,1.0)")?,
        17 => text.write_str("vec4f(select(1.0,-1.0,arg.face))")?,
        _ => return Err(Error::Operand),
    }
    if s.register & 255 != 228 {
        text.write_char('.')?;
        for i in 0..4 {
            text.write_char(lane(s.register, i))?;
        }
    }
    text.write_str(suffix)?;
    Ok(())
}
fn predicate(t: &mut Text, p: Operand, scalar: bool) -> Result {
    if (p.register >> 8) & 15 == 13 {
        t.write_char('!')?;
    }
    t.write_str("p0.")?;
    for i in 0..if scalar { 1 } else { 4 } {
        t.write_char(lane(p.register, i))?;
    }
    Ok(())
}
const COMPARISON: [&str; 7] = ["", ">", "==", ">=", "<", "!=", "<="];
fn target(t: &mut Text, info: &Info, d: Operand) -> Result {
    let (k, n) = (kind(d), index(d));
    match k {
        6 if info.indexed_out => {
            write!(t, "outs[clamp({n}")?;
            if relative(d) {
                t.write_char('+')?;
                by(t, d)?;
            }
            t.write_str(",0,15)]")?;
        }
        0 => write!(t, "r{n}")?,
        3 => t.write_str("addr")?,
        19 => t.write_str("p0")?,
        _ => write!(t, "o{k}_{n}")?,
    }
    Ok(())
}
fn declaration(t: &mut Text, i: &Instruction) -> Result {
    let n = index(i.dest);
    let [a, b, c, d] = i.literals;
    if i.token & 65535 == 47 {
        writeln!(t, "const bdef{n} = {};", a != 0)?;
    } else if i.token & 65535 == 81 {
        // A direct bitcast of a NaN/Inf literal is invalid in a WGSL
        // const expression. A local let preserves all guest bits and
        // keeps the conversion in a runtime expression.
        writeln!(
            t,
            "fn def{n}()->vec4f{{let bits=vec4u({a}u,{b}u,{c}u,{d}u);return bitcast<vec4f>(bits);}}"
        )?;
    } else {
        writeln!(
            t,
            "fn idef{n}()->vec4i{{return bitcast<vec4i>(vec4u({a}u,{b}u,{c}u,{d}u));}}"
        )?;
    }
    Ok(())
}
// Of an instruction of ps_1_x: it runs beside the one before, on what the registers held then.
const PAIRED: u32 = 1 << 30;
// Of a sampler's style: its reads add a bias to their level, or mirror an axis once or end in a
// colour, by the numbers that come with the constants (`Sampling`).
const BIASED: u32 = 1 << 12;
const AIMED: u32 = 1 << 13;
fn header(t: &mut Text, info: &Info, post: bool) -> Result {
    let p = info.version.pixel;
    if p && info.color_out != 0 {
        t.write_str(include_str!("srgb.wgsl"))?;
        if info.fog {
            t.write_str(include_str!("fog.wgsl"))?;
        }
    }
    // The second VS tail register contains point limits.
    let used = info.highest + 1 + usize::from(!p);
    let sampled = info.style.iter().any(|style| style & (BIASED | AIMED) != 0);
    if sampled {
        t.write_str("struct Sampling { border:vec4f, mirror:vec3u, bias:f32 }\n")?;
    }
    writeln!(t, "struct Constants {{ c:array<vec4f,{used}>,")?;
    if info.ints != 0 {
        writeln!(t, "ints:array<vec4i,{}>,", info.ints)?;
    }
    if info.bools != 0 {
        writeln!(t, "bools:array<vec4u,{}>,", info.bools)?;
    }
    if info.bumps != 0 {
        writeln!(t, "bump:array<vec4f,{}>,", info.bumps * 2)?;
    }
    if !p {
        t.write_str("/*clip planes:array<vec4f,6>, */\n")?;
    }
    if p && info.fog {
        t.write_str("curve:vec4f, tint:vec4f,\n")?;
    }
    if sampled {
        writeln!(t, "sampling:array<Sampling,{}>,", if p { 16 } else { 4 })?;
    }
    t.write_str("}\n")?;
    writeln!(
        t,
        "@group({}) @binding(0) var<uniform> bank:Constants;",
        if post { 2 } else { p as u8 }
    )?;
    if p && info.version.major == 1 && info.version.minor < 4 {
        writeln!(t, "fn stageUV(uv:vec4f, stage:u32)->vec4f{{
            if ((u32(bank.c[{}].w) & (1u << stage)) == 0u) {{ return uv; }}
            return select(uv/uv.w,vec4f(0.0),uv.w==0.0);
        }}", info.highest)?;
    }
    for (i, &n) in info.sampler_list[..info.samples].iter().enumerate() {
        // A fixed fragment uses group 1 for textures and 2 for VS constants.
        // Leave the first sixteen texture/sampler pairs for the pixel stage.
        let group = if post { 1 } else { 2 };
        let binding = 2 * i + if p { 0 } else { 32 };
        if info.style[n] & 3 == 1 || info.style[n] & 64 != 0 {
            if info.sampler[n] != 2 {
                return Err(Error::Layout);
            }
            writeln!(
                t,
                "@group({group}) @binding({binding}) var tex{n}:texture_depth_2d;"
            )?;
            writeln!(
                t,
                "@group({group}) @binding({}) var samp{n}:sampler{};",
                binding + 1,
                if info.style[n] & 64 == 0 {
                    "_comparison"
                } else {
                    ""
                }
            )?;
            continue;
        }
        let dim = match info.sampler[n] {
            2 => "2d",
            3 => "cube",
            4 => "3d",
            _ => return Err(Error::Declaration),
        };
        writeln!(
            t,
            "@group({group}) @binding({binding}) var tex{n}:texture_{dim}<f32>;"
        )?;
        writeln!(
            t,
            "@group({group}) @binding({}) var samp{n}:sampler;",
            binding + 1
        )?;
    }
    if info.beyond {
        // Zero past what the program ever wrote, and wherever the hardware processes vertices:
        // the draw says where they end (`vertex_constants`).
        writeln!(t, "struct High {{ c:array<vec4f,{}>, }}", info.registers().max(LOW + 1) - LOW)?;
        writeln!(t, "@group({}) @binding(1) var<uniform> high:High;", if post { 2 } else { 0 })?;
        writeln!(t, "fn highC(n:i32)->vec4f{{if(n<i32(bank.c[{}].w)){{return high.c[n-{LOW}];}}\nreturn vec4f(0.0);}}",
            info.highest + 1)?;
    }
    if info.dynamic {
        t.write_str("fn loadC(n:i32)->vec4f{\n")?;
        for (i, &defined) in info.definitions[..info.registers()].iter().enumerate() {
            if defined {
                writeln!(t, "if(n=={i}){{return def{i}();}}")?;
            }
        }
        let highest = info.highest;
        // Past them the hardware reads zero, and a bank of its own has the rest.
        let past = if info.beyond { "highC(n)" } else { "vec4f(0.0)" };
        writeln!(t, "if(n>={highest}){{return {past};}}if(n<0){{return vec4f(0.0);}}return bank.c[n];}}")?;
    }
    t.write_str("struct Inputs {\n")?;
    if p {
        t.write_str("/*clip @location(12) clip0:vec4f, @location(13) clip1:vec2f, */\n")?;
        t.write_str("@builtin(position) pos:vec4f,\n@builtin(front_facing) face:bool,\n")?;
        if info.fog {
            t.write_str("@location(10) fog:vec4f,\n")?;
        }
    }
    let mut locations = 0u32;
    for n in 0..16 {
        let sem = info.input[n];
        if sem != NONE {
            let (loc, ty) = if p {
                (
                    if info.version.major <= 2 {
                        n as u32
                    } else {
                        location(sem)?
                    },
                    "vec4f",
                )
            } else if info.layout == u32::MAX {
                let ty = match info.attributes[n][1] {
                    0 => "f32",
                    1 | 9 | 11 | 15 => "vec2f",
                    2 => "vec3f",
                    3 | 4 | 8 | 10 | 12 | 16 => "vec4f",
                    5 => "vec4u",
                    7 => "vec4i",
                    6 => "vec2i",
                    255 => continue,
                    _ => return Err(Error::Layout),
                };
                (info.input_order[n], ty)
            } else if info.layout == 0 {
                (info.input_order[n], "vec4f")
            } else {
                match (sem, info.layout) {
                    (0, 0x2 | 0x42 | 0x102 | 0x142) => (0, "vec3f"),
                    (10, 0x42 | 0x142) => (1, "vec4f"),
                    (5, 0x102) => (1, "vec2f"),
                    (5, 0x142) => (2, "vec2f"),
                    _ => return Err(Error::Layout),
                }
            };
            if locations & (1 << loc) != 0 {
                return Err(Error::Declaration);
            }
            locations |= 1 << loc;
            // All probe pipelines are single-sampled. The only covered
            // sample is the center, including for D3DSPDM_MSAMPCENTROID.
            // Match the corresponding vertex output's sampling qualifier.
            // Mark COLOR0/1 only on the inter-stage interface. Locations
            // zero and one on vertex inputs and MRT outputs are unrelated.
            if p && loc < 2 {
                t.write_str("/*flat*/")?;
            }
            writeln!(t, "@location({loc}) v{n}:{ty},")?;
        }
        if p && info.texcoords & (1 << n) != 0 {
            writeln!(t, "@location({}) t{n}:vec4f,", n + 2)?;
        }
    }
    if p {
        for (at, &(_, sem, _)) in info.more[..info.shared].iter().enumerate() {
            let loc = location(sem)?;
            if locations & (1 << loc) != 0 {
                return Err(Error::Declaration);
            }
            locations |= 1 << loc;
            writeln!(t, "@location({loc}) w{at}:vec4f,")?;
        }
    }
    if !p && (locations == 0 || info.points != 0) {
        t.write_str("@builtin(vertex_index) vertex:u32,\n")?;
    }
    t.write_str("}\nstruct ResultData {\n")?;
    if !p {
        t.write_str("/*clip @location(12) clip0:vec4f, @location(13) clip1:vec2f, */\n")?;
    }
    for l in &info.links[..info.linked] {
        let (k, n) = (l.kind, l.index);
        match l.location {
            POSITION => t.write_str("@builtin(position) @invariant pos:vec4f,\n")?,
            DEPTH => t.write_str("@builtin(frag_depth) depth:f32,\n")?,
            loc => {
                if !p && loc < 2 {
                    t.write_str("/*flat*/")?;
                }
                writeln!(t, "@location({loc}) o{k}_{n}:vec4f,")?;
            }
        }
    }
    t.write_str("}\n")?;
    if p {
        t.write_str("@fragment fn ps_main")?;
    } else {
        t.write_str("@vertex fn vs_main")?;
    }
    t.write_str("(arg:Inputs)->ResultData{\nvar result:ResultData;\n")?;
    for n in 0..32 {
        if info.temp & (1 << n) != 0 {
            writeln!(t, "var r{n}:vec4f;")?;
        }
    }
    if info.predicate {
        t.write_str("var p0:vec4<bool>;\n")?;
    }
    if info.opcodes[0] & (1 << 27) != 0 {
        t.write_str("var aL:i32;\n")?;
    }
    if !p {
        t.write_str("var addr:vec4f;\n")?;
    }
    for n in 0..16 {
        let sem = info.input[n];
        if sem == NONE {
            continue;
        }
        write!(t, "let v{n}=")?;
        if info.layout == u32::MAX {
            match info.attributes[n][1] {
                0 => writeln!(t, "vec4f(arg.v{n},0.0,0.0,1.0);")?,
                1 | 9 | 11 | 15 => writeln!(t, "vec4f(arg.v{n},0.0,1.0);")?,
                2 => writeln!(t, "vec4f(arg.v{n},1.0);")?,
                3 | 8 | 10 | 12 | 16 => writeln!(t, "arg.v{n};")?,
                5 | 7 => writeln!(t, "vec4f(arg.v{n});")?,
                4 => writeln!(t, "arg.v{n}.bgra;")?,
                6 => writeln!(t, "vec4f(vec2f(arg.v{n}),0.0,1.0);")?,
                255 => writeln!(t, "vec4f(0.0,0.0,0.0,1.0);")?,
                _ => return Err(Error::Layout),
            }
        } else if p && info.more[..info.shared].iter().any(|one| one.0 == n) {
            // Each semantic gives the lanes its own declaration names.
            t.write_str("vec4f(")?;
            for (bit, lane) in LANES.iter().enumerate() {
                let of = info.more[..info.shared].iter()
                    .rposition(|one| one.0 == n && one.2 & (1 << bit) != 0);
                match of {
                    Some(at) => write!(t, "arg.w{at}.{lane},")?,
                    None => write!(t, "arg.v{n}.{lane},")?,
                }
            }
            t.write_str(");\n")?;
        } else if p || info.layout == 0 {
            writeln!(t, "arg.v{n};")?;
        } else {
            match sem {
                0 => writeln!(t, "vec4f(arg.v{n},1.0);")?,
                10 => writeln!(t, "arg.v{n}.bgra;")?,
                5 => writeln!(t, "vec4f(arg.v{n},0.0,1.0);")?,
                _ => return Err(Error::Layout),
            }
        }
    }
    if info.indexed_in {
        t.write_str("var ins=array<vec4f,16>(")?;
        for (n, &sem) in info.input.iter().enumerate() {
            if sem == NONE {
                t.write_str("vec4f(0.0),")?;
            } else {
                write!(t, "v{n},")?;
            }
        }
        t.write_str(");\n")?;
    }
    if info.indexed_out {
        t.write_str("var outs:array<vec4f,16>;\n")?;
    }
    for l in info.links[..info.linked].iter().filter(|l| l.of == l.index) {
        let init = if (l.kind == 5 || (l.kind == 31 && info.version.major < 3)) && l.index == 0 {
            "=vec4f(1.0)"
        } else {
            ""
        };
        writeln!(t, "var o{}_{}:vec4f{init};", l.kind, l.index)?;
    }
    Ok(())
}
fn footer(t: &mut Text, info: &Info) -> Result {
    if info.indexed_out {
        for l in info.links[..info.linked].iter().filter(|l| l.kind == 6 && l.of == l.index) {
            writeln!(t, "o6_{0}=outs[{0}];", l.index)?;
        }
    }
    for l in &info.links[..info.linked] {
        let (k, n) = (l.kind, l.of);
        match l.location {
            POSITION => {
                writeln!(t, "/*clip let vertexPos = o{k}_{n}; */")?;
                t.write_str("/*clip
    result.clip0 = clipFirst(vertexPos, bank.planes);
    result.clip1 = clipLast(vertexPos, bank.planes);
    */\n")?;
                writeln!(
                    t,
                    "result.pos=vec4f(o{k}_{n}.xy+o{k}_{n}.w*bank.c[{}].xy*0.5,o{k}_{n}.zw);",
                    info.highest
                )?;
            }
            DEPTH => writeln!(t, "result.depth=o{k}_{n}.x;")?,
            _ if k == 5 => writeln!(t, "result.o{k}_{n}=saturate(o{k}_{n});")?,
            _ => writeln!(t, "result.o{k}_{}=o{k}_{n};", l.index)?,
        }
    }
    if info.fog && !info.version.pixel {
        // A vertex shader supplies oFog directly. Without it use specular
        // alpha, or zero when neither output was written. Preserve clip Z
        // separately so table fog takes precedence over either source.
        let (output, amount) = if info.rasters & 2 != 0 {
            ("o4_1", "o4_1.x")
        } else if info.colors & 2 != 0 {
            ("o31_10", "o5_1.a")
        } else {
            ("o31_10", "0.0")
        };
        writeln!(t, "result.{output}=vec4f({amount},o4_0.z*o4_0.w,0.0,0.0);")?;
    }
    if info.points != 0 {
        t.write_str("let offsets=array<vec2f,6>(vec2f(-1,-1),vec2f(1,-1),vec2f(-1,1),vec2f(-1,1),vec2f(1,-1),vec2f(1,1));let corner=offsets[arg.vertex];\n")?;
        writeln!(t, "let limits=bank.c[{}];", info.highest + 1)?;
        if let Some(size) = info.links[..info.linked].iter().find(|l| l.location == 11) {
            writeln!(t, "let rawSize=o{}_{}.x;", size.kind, size.index)?;
        } else {
            t.write_str("let rawSize=limits.x;\n")?;
        }
        writeln!(t,"let pixels=min(max(rawSize,limits.y),limits.z);result.pos=vec4f(result.pos.xy+corner*pixels*0.5*bank.c[{}].xy*result.pos.w,result.pos.zw);",info.highest)?;
        if info.points == 2 {
            for l in &info.links[..info.linked] {
                if (2..=9).contains(&l.location) {
                    writeln!(
                        t,
                        "result.o{}_{}=vec4f(corner*0.5+0.5,0.0,1.0);",
                        l.kind, l.index
                    )?;
                }
            }
        }
    }
    // Discard after implicit-derivative texture reads.
    if info.version.pixel {
        t.write_str("/*clip clipFragment(arg.clip0, arg.clip1); */\n")?;
    }
    if info.version.pixel && info.color_out & 1 != 0 {
        // Only in the pipelines of a draw that tests it: a shader that may discard has a tiled GPU
        // shade what is hidden too, and any GPU test depth after it.
        writeln!(
            t,
            "/*tested let alpha=bank.c[{}];let opacity=saturate(o8_0.a);",
            info.highest
        )?;
        t.write_str("if(alpha.x!=8.0){let a=opacity;let b=alpha.y;let ok=array<bool,8>(false,(a < b),(a == b),(a <= b),(a > b),(a != b),(a >= b),true);if(!ok[u32(alpha.x)-1u]){discard;}} */\n")?;
    }
    if info.version.pixel {
        if info.fog && info.color_out & 1 != 0 {
            t.write_str("result.o8_0=legacyFog(result.o8_0,arg.fog,arg.pos.w,bank.curve,bank.tint);\n")?;
        }
        for n in 0..4 {
            if info.color_out & (1 << n) != 0 {
                writeln!(
                    t,
                    "result.o8_{n}=encodeOutput(result.o8_{n},u32(bank.c[{}].z)&{}u);",
                    info.highest,
                    if n == 0 { 3 } else { 1 }
                )?;
            }
        }
    }
    t.write_str("return result;\n}\n")?;
    Ok(())
}
fn expression(t: &mut Text, info: &Info, i: &Instruction) -> Result {
    let op = i.token & 65535;
    let ctl = (i.token >> 16) & 255;
    match op {
        1 => t.write_str("s0")?,
        2 => t.write_str("s0+s1")?,
        3 => t.write_str("s0-s1")?,
        4 => t.write_str("s0*s1+s2")?,
        5 => t.write_str("s0*s1")?,
        6 => t.write_str("vec4f(safeRcp(s0.w))")?,
        7 => t.write_str("vec4f(safeRsq(s0.w))")?,
        8 => t.write_str("vec4f(dot(s0.xyz,s1.xyz))")?,
        9 => t.write_str("vec4f(dot(s0,s1))")?,
        10 => t.write_str("min(s0,s1)")?,
        11 => t.write_str("max(s0,s1)")?,
        12 => t.write_str("select(vec4f(0),vec4f(1),s0<s1)")?,
        13 => t.write_str("select(vec4f(0),vec4f(1),s0>=s1)")?,
        14 => t.write_str("vec4f(exp2(s0.w))")?,
        15 => t.write_str("vec4f(safeLog(s0.w))")?,
        16 => t.write_str("vec4f(1.0,max(s0.x,0.0),select(0.0,min(exp2(min(clamp(s0.w,-128.0,128.0)*safeLog(s0.y),127.99999)),maxFloat),s0.x>0.0 && s0.y>0.0),1.0)")?,
        17 => t.write_str("vec4f(1.0,s0.y*s1.y,s0.z,s1.w)")?,
        18 => t.write_str("mix(s2,s1,s0)")?,
        19 => t.write_str("fract(s0)")?,
        20..=24 => {
            let suffix = if op >= 22 { ".xyz" } else { "" };
            write!(t,"vec4f(dot(s0{suffix},s1{suffix})")?;
            for k in 1..4 {
                if k < rows(op) {
                    write!(t,",dot(s0{suffix},")?;
                    source(t, info, i.sources[1], k)?;
                    write!(t,"{suffix})")?;
                } else {
                    t.write_str(",0.0")?;
                }
            }
            t.write_char(')')?;
        }
        32 => t.write_str("vec4f(min(exp2(min(s1.x*safeLog(s0.x),127.99999)),maxFloat))")?,
        33 => t.write_str("vec4f(cross(s0.xyz,s1.xyz),0.0)")?,
        34 => t.write_str("sign(s0)")?,
        35 => t.write_str("abs(s0)")?,
        36 => t.write_str("s0*safeRsq(dot(s0.xyz,s0.xyz))")?,
        37 => t.write_str("vec4f(cos(s0.x),sin(s0.x),0.0,0.0)")?,
        46 if info.version.major == 1 => t.write_str("floor(s0)")?,
        46 => t.write_str("floor(s0+vec4f(0.5))")?,
        64 if info.version.minor < 4 => t.write_str("vec4f(saturate(s0.xyz),1.0)")?,
        64 => t.write_str("s0")?,
        86 => t.write_str("vec4f(product,1.0)")?,
        85 => write!(t,"vec4f(dot(arg.t{}.xyz,s0.xyz))",index(i.dest)-16)?,
        89 => write!(t,"vec4f(s0.xy+bank.bump[{0}].xy*s1.x+bank.bump[{0}].zw*s1.y,0.0,0.0)",index(i.dest)*2)?,
        _ if samples_texture(op) => {
            let n = index(i.sources[1]);
            let coords = if info.sampler[n] == 2 { "xy" } else { "xyz" };
            let style = info.style[n];
            let proj = if ctl == 1 { "/s0.w" } else { "" };
            if style & 64 != 0 {
                // INTZ returns depth in all four channels, without comparison.
                write!(t, "vec4f(textureSampleLevel(tex{n},samp{n},s0.xy{proj},0))")?;
                return Ok(());
            }
            if style & 3 == 1 {
                write!(t,"vec4f(textureSampleCompareLevel(tex{n},samp{n},s0.xy{proj},clamp(s0.z{proj},0.0,1.0)))")?;
                return Ok(());
            }
            let border = if info.sampler[n] == 3 {
                0
            } else {
                (style >> 2) & if info.sampler[n] == 2 { 3 } else { 7 }
            };
            if border != 0 {
                t.write_str("select(")?;
            }
            if style & 3 > 1 || style & 32 != 0 {
                t.write_str("vec4f(")?;
            }
            // D3DSAMP_MIPMAPLODBIAS is added to the level a read takes, whoever names it.
            let biased = style & BIASED != 0;
            let how = if op == 93 {
                "textureSampleGrad"
            } else if op == 95 {
                "textureSampleLevel"
            } else if ctl == 2 || biased {
                "textureSampleBias"
            } else {
                "textureSample"
            };
            write!(t, "{how}(tex{n},samp{n},")?;
            if style & AIMED != 0 && info.sampler[n] != 3 {
                // D3DTADDRESS_MIRRORONCE: the sampler clamps what is mirrored here.
                write!(t, "select(s0.{coords}{proj},abs(s0.{coords}{proj}),\
                    bank.sampling[{n}].mirror.{coords}!=vec{}u(0u))", coords.len())?;
            } else {
                write!(t, "s0.{coords}{proj}")?;
            }
            if op == 93 {
                for step in ["s2", "s3"] {
                    write!(t, ",{step}.{coords}")?;
                    if biased {
                        write!(t, "*exp2(bank.sampling[{n}].bias)")?;
                    }
                }
            }
            if ctl == 2 || op == 95 {
                t.write_str(",s0.w")?;
                // The view starts at the effective SetLOD. Explicit texldl
                // addresses the original chain and must use its old origin.
                if op == 95 && style >> 7 & 31 != 0 {
                    write!(t, "-{}.0", style >> 7 & 31)?;
                }
                if biased {
                    write!(t, "+bank.sampling[{n}].bias")?;
                }
            } else if biased && op != 93 {
                write!(t, ",bank.sampling[{n}].bias")?;
            }
            t.write_char(')')?;
            if style & 32 != 0 {
                t.write_str(".yx,1.0,1.0)")?;
            }
            if style & 3 == 2 {
                t.write_str(".x,1.0,1.0,1.0)")?;
            }
            if style & 3 == 3 {
                t.write_str(".xy,1.0,1.0)")?;
            }
            if border != 0 {
                if style & AIMED != 0 {
                    write!(t, ",bank.sampling[{n}].border,false")?;
                } else {
                    t.write_str(",vec4f(0.0),false")?;
                }
                for (j, axis) in LANES.iter().enumerate().take(3) {
                    if (border >> j) & 1 != 0 {
                        write!(t, " || (s0.{axis}{proj} < 0.0) || (s0.{axis}{proj} > 1.0)")?;
                    }
                }
                t.write_char(')')?;
            }
        }
        78 if !info.version.pixel && info.version.major == 1 => t.write_str("vec4f(exp2(floor(s0.w)),fract(s0.w),exp2(s0.w),1.0)")?,
        79 if !info.version.pixel && info.version.major == 1 => t.write_str("vec4f(floor(safeLog(s0.w)),select(abs(s0.w)/exp2(floor(safeLog(s0.w))),1.0,s0.w==0.0),safeLog(s0.w),1.0)")?,
        78 => t.write_str("vec4f(exp2(s0.w))")?,
        79 => t.write_str("vec4f(safeLog(s0.w))")?,
        80 => t.write_str("select(s2,s1,s0>vec4f(0.5))")?,
        88 => t.write_str("select(s2,s1,s0>=vec4f(0.0))")?,
        90 => t.write_str("vec4f(dot(s0.xy,s1.xy)+s2.x)")?,
        91 => t.write_str("dpdx(s0)")?,
        92 => t.write_str("dpdy(s0)")?,
        94 => write!(t, "s0 {} s1", COMPARISON[ctl as usize])?,
        _ => return Err(Error::Opcode),
    }
    Ok(())
}
/// `if(...)` of a boolean register or of a lane of the predicate.
fn condition(t: &mut Text, info: &Info, b: Operand) -> Result {
    t.write_str("if(")?;
    if kind(b) == 19 {
        predicate(t, b, true)?;
    } else {
        let n = index(b);
        if (b.register >> 8) & 15 == 13 {
            t.write_char('!')?;
        }
        if info.bool_defs[n] {
            write!(t, "bdef{n}")?;
        } else {
            write!(t, "(bank.bools[{}][{}]!=0u)", n / 4, n % 4)?;
        }
    }
    t.write_char(')')?;
    Ok(())
}
#[derive(Default)]
struct Flow {
    // PAD rows retain both the instruction offset (unique WGSL name) and
    // the coordinate stage (eye vector component for TEXM3x3VSPEC).
    pads: [(usize, usize); 2],
    pad_count: usize,
    blocks: [u8; 32],
    depth: usize,
}
impl Flow {
    fn open(&mut self, code: u8) -> Result {
        *self.blocks.get_mut(self.depth).ok_or(Error::Limit)? = code;
        self.depth += 1;
        Ok(())
    }
    // Of the program or of a subroutine, and not in a block of it.
    fn at_the_end(&self) -> bool {
        self.depth == 0 || self.blocks[self.depth - 1] == 25
    }
    fn close(&mut self) -> Result<u8> {
        self.depth = self.depth.checked_sub(1).ok_or(Error::Control)?;
        Ok(self.blocks[self.depth])
    }
    fn matrix(&mut self, t: &mut Text, info: &Info, i: &Instruction) -> Result {
        let op = i.token & 65535;
        // A depth instruction only reads its stage. The other matrix results
        // use the writable temporary assigned by Legacy::lower.
        let n = if op == 84 { index(i.dest) } else { index(i.dest) - 16 };
        let (first, a) = self.pads[0];
        let (second, b) = self.pads[1];
        let required = if matches!(op, 72 | 84) { 1 } else { 2 };
        if self.pad_count != required {
            return Err(Error::Opcode);
        }
        self.pad_count = 0;
        t.write_str("let src=")?;
        source(t, info, i.sources[0], 0)?;
        write!(t, "; let last=dot(arg.t{n}.xyz,src.xyz); ")?;
        if op == 84 {
            // TEXM3x2DEPTH: z/w, including 0/0 -> 1. Do not divide on the zero path.
            write!(t, "if(last==0.0){{o9_0=vec4f(1.0);}}else{{o9_0=vec4f(saturate(row{first}/last));}}")?;
            return Ok(());
        }
        if op == 72 {
            write!(t, "let s0=vec4f(row{first},last,0.0,0.0); ")?;
            return Ok(());
        }
        write!(t, "let product=vec3f(row{first},row{second},last); ")?;
        match op {
            74 => t.write_str("let s0=vec4f(product,0.0); ")?,
            76 | 77 => {
                if op == 76 {
                    t.write_str("let eye=")?;
                    source(t, info, i.sources[2], 0)?;
                    t.write_str(".xyz; ")?;
                } else {
                    write!(t, "let eye=vec3f(arg.t{a}.w,arg.t{b}.w,arg.t{n}.w); ")?;
                }
                t.write_str("let s0=vec4f(2.0*dot(product,eye)/dot(product,product)*product-eye,0.0); ")?;
            }
            86 => {}
            _ => return Err(Error::Opcode),
        }
        Ok(())
    }
    fn next(&mut self, t: &mut Text, info: &Info, i: &Instruction) -> Result {
        let op = i.token & 65535;
        let d = i.dest;
        let mask = d.register & 15;
        let stack = &self.blocks[..self.depth];
        if i.sources[..i.count as usize]
            .iter()
            .any(|&s| relative(s) && s.relative >> 27 == 15)
            && !stack.contains(&27)
        {
            return Err(Error::Control);
        }
        if matches!(op, 44 | 45 | 96) && !stack.iter().any(|&op| matches!(op, 27 | 38)) {
            return Err(Error::Control);
        }
        match op {
            0 | 31 | 47 | 48 | 81 => return Ok(()),
            27 | 38 => {
                let n = index(i.sources[usize::from(op == 27)]);
                let k = self.depth;
                self.open(op as u8)?;
                write!(t, "{{let step{k}=")?;
                if info.int_defs[n] {
                    writeln!(t, "idef{n}();")?;
                } else {
                    writeln!(t, "bank.ints[{n}];")?;
                }
                if op == 27 {
                    writeln!(t, "let saved{k}=aL;")?;
                }
                writeln!(t, "for(var loop{k}=0;loop{k}<step{k}.x;loop{k}++){{")?;
                if op == 27 {
                    writeln!(t, "aL=step{k}.y+loop{k}*step{k}.z;")?;
                }
            }
            29 | 39 | 43 => {
                let prev = self.close()?;
                if !matches!((prev, op), (27, 29) | (38, 39) | (40..=42, 43)) {
                    return Err(Error::Control);
                }
                t.write_str("}\n")?;
                if op == 29 {
                    writeln!(t, "aL=saved{};", self.depth)?;
                }
                if op != 43 {
                    t.write_str("}\n")?;
                }
            }
            96 | 40 if kind(i.sources[0]) == 19 => {
                t.write_str("if(")?;
                predicate(t, i.sources[0], true)?;
                if op == 96 {
                    t.write_str("){break;}\n")?;
                } else {
                    self.open(40)?;
                    t.write_str("){\n")?;
                }
            }
            40 => {
                self.open(40)?;
                condition(t, info, i.sources[0])?;
                t.write_str("{\n")?;
            }
            41 | 45 => {
                let compare = COMPARISON[((i.token >> 16) & 255) as usize];
                t.write_str("if(")?;
                source(t, info, i.sources[0], 0)?;
                write!(t, ".x {compare} ")?;
                source(t, info, i.sources[1], 0)?;
                t.write_str(".x")?;
                if op == 45 {
                    t.write_str("){break;}\n")?;
                } else {
                    self.open(41)?;
                    t.write_str("){\n")?;
                }
            }
            42 => {
                if !matches!(self.close()?, 40 | 41) {
                    return Err(Error::Control);
                }
                self.open(42)?;
                t.write_str("}else{\n")?;
            }
            44 => t.write_str("break;\n")?,
            71 | 73 => {
                let n = index(d);
                *self.pads.get_mut(self.pad_count).ok_or(Error::Opcode)? = (i.at, n);
                self.pad_count += 1;
                write!(t, "let row{}=dot(arg.t{n}.xyz,", i.at)?;
                source(t, info, i.sources[0], 0)?;
                t.write_str(".xyz);\n")?;
            }
            84 => {
                t.write_str("{ ")?;
                self.matrix(t, info, i)?;
                t.write_str(" }\n")?;
            }
            87 => t.write_str("o9_0=vec4f(select(saturate(r5.x/r5.y),1.0,r5.y==0.0));\n")?,
            65 => {
                // TEXKILL reads xyz on SM1 and only the named lanes on SM2+.
                // A scalar comparison already yields bool. Only vectors need any().
                let tested = if info.version.major == 1 { 7 } else { mask };
                if i.token & (1 << 28) != 0 {
                    // Of the lanes named, those the predicate lets be tested.
                    t.write_str("if(any((")?;
                    target(t, info, d)?;
                    t.write_str("<vec4f(0.0))&")?;
                    predicate(t, i.predicate, false)?;
                    writeln!(t, "&vec4<bool>({},{},{},{}))){{discard;}}", tested & 1 != 0,
                        tested & 2 != 0, tested & 4 != 0, tested & 8 != 0)?;
                    return Ok(());
                }
                let width = tested.count_ones();
                t.write_str(if width == 1 { "if(" } else { "if(any(" })?;
                if kind(d) == 3 {
                    write!(t, "arg.t{}", index(d))?;
                } else {
                    target(t, info, d)?;
                }
                t.write_char('.')?;
                for (bit, &lane) in LANES.iter().enumerate() {
                    if tested & (1 << bit) != 0 {
                        t.write_char(lane)?;
                    }
                }
                if width == 1 {
                    t.write_str("<0.0){discard;}\n")?;
                } else {
                    writeln!(t, "<vec{width}f(0.0))){{discard;}}")?;
                }
            }
            _ => {
                t.write_str("{ ")?;
                for (j, &s) in i.sources[..i.count as usize].iter().enumerate() {
                    if kind(s) == 10 {
                        continue;
                    }
                    if matches!(op, 72 | 74 | 76 | 77 | 86) {
                        self.matrix(t, info, i)?;
                        break;
                    }
                    if j == 0 && op == 66 && info.version.major == 1 && info.version.minor < 4 {
                        let n = index(i.sources[1]);
                        writeln!(t, "let s0=stageUV(arg.t{n},{n}u);")?;
                    } else if j == 0 && matches!(op, 67..=70 | 82 | 83) {
                        let n = index(i.sources[1]);
                        t.write_str("let src=")?;
                        source(t, info, s, 0)?;
                        t.write_str("; ")?;
                        match op {
                            67 | 68 => {
                                writeln!(
                                    t,
                                    "let m=bank.bump[{}]; let lum=bank.bump[{}];",
                                    n * 2,
                                    n * 2 + 1
                                )?;
                                writeln!(t, "let uv=stageUV(arg.t{n},{n}u);")?;
                                t.write_str("let s0=vec4f(uv.xy+m.xy*src.x+m.zw*src.y,uv.zw);")?;
                            }
                            69 => t.write_str("let s0=vec4f(src.wx,0.0,1.0);")?,
                            70 => t.write_str("let s0=vec4f(src.yz,0.0,1.0);")?,
                            82 => t.write_str("let s0=vec4f(src.xyz,1.0);")?,
                            83 => {
                                writeln!(t, "let s0=vec4f(dot(arg.t{n}.xyz,src.xyz),0.0,0.0,1.0);")?
                            }
                            _ => return Err(Error::Opcode),
                        }
                    } else {
                        write!(t, "let s{j}=")?;
                        source(t, info, s, 0)?;
                        t.write_str("; ")?;
                    }
                }
                let predicated = i.token & (1 << 28) != 0;
                if predicated {
                    t.write_str("let val=select(")?;
                    target(t, info, d)?;
                    t.write_char(',')?;
                } else {
                    t.write_str("let val=")?;
                }
                if d.register & 16 != 0 {
                    t.write_str("saturate(")?;
                }
                let scale = result_scale(i, info.version)?;
                if scale.is_some() {
                    t.write_char('(')?;
                }
                let lanes = i.sources[1].register & 255;
                let turned = samples_texture(op) && lanes != 228;
                if turned {
                    t.write_char('(')?;
                }
                expression(t, info, i)?;
                if turned {
                    t.write_str(").")?;
                    for at in 0..4 {
                        t.write_char(lane(lanes, at))?;
                    }
                }
                if let Some(factor) = scale {
                    write!(t, ")*{factor}")?;
                }
                if op == 68 {
                    t.write_str("*vec4f(vec3f(saturate(src.z*lum.x+lum.y)),1.0)")?;
                }
                if d.register & 16 != 0 {
                    t.write_char(')')?;
                }
                if predicated {
                    t.write_char(',')?;
                    predicate(t, i.predicate, false)?;
                    t.write_char(')')?;
                }
                t.write_str("; ")?;
                target(t, info, d)?;
                if mask == 15 {
                    t.write_str("=val; }\n")?;
                } else {
                    t.write_str("=select(")?;
                    target(t, info, d)?;
                    writeln!(
                        t,
                        ",val,vec4<bool>({},{},{},{})); }}",
                        mask & 1 != 0,
                        mask & 2 != 0,
                        mask & 4 != 0,
                        mask & 8 != 0
                    )?;
                }
            }
        }
        Ok(())
    }
}
const MATH: &str = r#"
const maxFloat=0x1.fffffep+127f;
fn safeRcp(x:f32)->f32{
    return select(clamp(1.0/x,-maxFloat,maxFloat),maxFloat,x==0.0);
}
fn safeRsq(x:f32)->f32{
    return select(min(inverseSqrt(abs(x)),maxFloat),maxFloat,x==0.0);
}
fn safeLog(x:f32)->f32{
    return select(log2(abs(x)),-maxFloat,x==0.0);
}
"#;
// D3D9 skips a bound vertex shader on POSITIONT. Pass the declaration's
// colours and UVs directly to the PS. Keep the shader and its register file
// bound for the next untransformed draw.
fn transformed(
    t: &mut Text,
    info: &mut Info,
    decl: &crate::declarations::Declaration,
    post: bool,
    requested: u32,
    meta: &mut [u32; 72],
) -> Result {
    if info.points != 0 {
        return Err(Error::Layout);
    }
    let highest = info.highest;
    let fog = info.fog;
    let requested = requested | if fog { 2 } else { 0 };
    *info = Info::new(info.version, u32::MAX);
    info.highest = highest;
    info.link(4, 0, POSITION)?;
    if decl.attribute(9)[1] != 3 {
        return Err(Error::Layout);
    }
    let mut sources = [0usize; 32];
    // Preserve the usual COLOR0..1, TEXCOORD0..7 attribute numbers.
    // Allocate extra semantics in the remaining input slots on demand.
    let mut free = 0xfffeu32 & !(requested << 1 & 0x7fe);
    for sem in decl.semantics() {
        let n = if sem == 9 {
            0
        } else {
            let at = location(sem)?;
            if requested & (1 << at) == 0 {
                continue;
            }
            let n = if at < 10 {
                at + 1
            } else {
                free.trailing_zeros()
            };
            if n >= 16 {
                return Err(Error::Layout);
            }
            free &= !(1 << n);
            sources[at as usize] = n as usize;
            n as usize
        };
        let attr = decl.attribute(sem);
        info.input[n] = sem;
        info.input_order[n] = n as u32;
        info.attributes[n] = attr;
        meta[24 + n] = sem | 0x80000000;
        meta[40 + n * 2..42 + n * 2].copy_from_slice(&attr);
    }
    for at in 0..32 {
        if requested & (1 << at) != 0 {
            info.link(31, at as usize, at)?;
        }
    }
    header(t, info, post)?;
    writeln!(
        t,
        "let screen = (v0.xy+bank.c[{highest}].zw)*bank.c[{highest}].xy;
let clipW=select(1.0,1.0/v0.w,v0.w>0.0);
o4_0=vec4f(screen.x-1.0,screen.y+1.0,v0.z,1.0)*clipW;"
    )?;
    for (at, n) in sources.into_iter().enumerate() {
        if n != 0 {
            writeln!(t, "o31_{at}=v{n};")?;
        }
    }
    if fog {
        // POSITIONT bypasses the bound VS. Fog comes from the declaration's
        // specular alpha or from screen-space depth, never from that shader.
        let factor = if sources[1] == 0 { "1.0" } else { "o31_1.a" };
        writeln!(t, "o31_10=vec4f({factor},v0.z*clipW,0.0,0.0);")?;
    }
    footer(t, info)?;
    meta[0] = highest as u32;
    Ok(())
}
/// The kinds of texture a read takes beside the one declared, a bit each: a flat one and a volume
/// stand in for one another, and a program of version 1, which declares none, takes a cube too.
fn read_as(version: Version, declared: u32) -> u32 {
    match declared {
        _ if version.major == 1 => 0b11100 & !(1 << declared),
        2 | 4 => 0b10100 & !(1 << declared),
        _ => 0,
    }
}
// Shader Model 1 has implicit color inputs and returns the last value of r0.
// In pre-1.4 pixel shaders each t register changes from a coordinate to a
// writable temporary. Lower it separately on each pass through the stream.
#[derive(Default)]
struct Legacy {
    written: u32,
}
/// What a version 8 declaration loads into each register of a vertex shader, as Direct3D 9 names
/// it: usage, and its number in the next byte. The register's own number says it.
const LOADED: [u32; 16] = [
    0, 1, 2, 3, 4, 10, 0x10a, 5, 0x105, 0x205, 0x305, 0x405, 0x505, 0x605, 0x705, 0x100,
];
/// Whether the device is Direct3D 8's, whose vertex shaders declare no inputs.
pub static mut BY_REGISTER: bool = false;
impl Legacy {
    fn lower(&mut self, i: &mut Instruction, info: &mut Info) -> Result {
        if i.token & 0x0f000000 != 0 {
            return Err(Error::Opcode);
        }
        let op = i.token & 65535;
        let v = info.version;
        let loaded = !v.pixel && unsafe { BY_REGISTER };
        if v.pixel && v.minor == 4 && op == 0xfffd {
            i.token = 0;
            return Ok(());
        }
        if v.pixel && i.token & PAIRED != 0 {
            // Co-issued CND bypasses the comparison in 1.1–1.3. In 1.4
            // it still compares each component, like an ordinary CND.
            i.token &= !PAIRED;
            if v.minor < 4 && op == 80 {
                i.token = 1;
                i.count = 1;
                i.sources[0] = i.sources[1];
            }
        }
        if op == 31 {
            if loaded && kind(i.dest) == 1 && index(i.dest) < 16 {
                i.declaration = LOADED[index(i.dest)];
            }
            return Ok(());
        }
        if !v.pixel && op == 1 && kind(i.dest) == 3 {
            i.token = 46;
        }
        if v.pixel && op == 64 && v.minor < 4 {
            let n = index(i.dest);
            if n >= 4 || kind(i.dest) != 3 {
                return Err(Error::Register);
            }
            i.sources[0].register = (3 << 27) | ((n as u32) << 16) | 228;
            i.count = 1;
        }
        if v.pixel && op == 89 {
            if v.minor != 4 || kind(i.dest) != 0 || index(i.dest) > 5 {
                return Err(Error::Register);
            }
            info.bumps = info.bumps.max(index(i.dest) + 1);
        }
        if v.pixel && matches!(op, 71..=74 | 76 | 77 | 84..=86) {
            if v.minor >= 4 || kind(i.dest) != 3 || index(i.dest) > 3 {
                return Err(Error::Register);
            }
            info.texcoords |= 1 << index(i.dest);
            if op == 84 {
                info.depth = true;
                // SM1 also exports r0 even when the only explicit write is depth.
                info.color_out |= 1;
                info.temp |= 1;
            }
        }
        if v.pixel && matches!(op, 66..=70 | 72 | 74 | 76 | 77 | 82 | 83) {
            let n = index(i.dest);
            if n >= 6
                || (v.minor < 4 && (kind(i.dest) != 3 || n >= 4))
                || (v.minor == 4 && kind(i.dest) != 0)
            {
                return Err(Error::Register);
            }
            if op != 66 && v.minor >= 4 {
                return Err(Error::Opcode);
            }
            if matches!(op, 67 | 68) {
                info.bumps = info.bumps.max(n + 1);
            }
            if matches!(op, 67 | 68 | 83) {
                info.texcoords |= 1 << n;
            }
            if op == 66 && v.minor < 4 {
                i.sources[0].register = (3 << 27) | ((n as u32) << 16) | 228;
            }
            // Keep the implicit sampler in slot 1 and preserve SPEC's eye constant.
            if op == 76 {
                i.sources[2] = i.sources[1];
            }
            i.sources[1].register = (10 << 27) | ((n as u32) << 16) | 228;
            i.count = if op == 76 { 3 } else { 2 };
            if info.sampler[n] == 0 {
                info.sampler[n] = 2;
                info.sampler_list[info.samples] = n;
                info.samples += 1;
            }
        }
        for s in &mut i.sources[..i.count as usize] {
            let n = index(*s);
            if loaded && kind(*s) == 1 && n < 16 && info.input[n] == NONE {
                info.input[n] = LOADED[n];
                info.input_order[n] = info.inputs;
                info.inputs += 1;
            }
            if v.pixel && kind(*s) == 1 && n < 2 && info.input[n] == NONE {
                info.input[n] = 10 | (n as u32) << 8;
                info.input_order[n] = n as u32;
            }
            if v.pixel && kind(*s) == 3 && n < 6 {
                if self.written & (1 << n) != 0 && !matches!(op, 64..=66) {
                    s.register = (s.register & 4095) | ((16 + n as u32) << 16);
                } else {
                    info.texcoords |= 1 << n;
                }
            }
            if v.pixel && kind(*s) == 2 && n >= 8 {
                return Err(Error::Register);
            }
        }
        if v.pixel && i.has_dest {
            let n = index(i.dest);
            match kind(i.dest) {
                0 if n < 6 => {
                    if n == 0 && op != 65 {
                        info.color_out = 1;
                    }
                }
                3 if n < 4 && v.minor < 4 && !matches!(op, 65 | 71 | 73 | 84) => {
                    self.written |= 1 << n;
                    i.dest.register = (i.dest.register & 4095) | ((16 + n as u32) << 16);
                }
                3 if n < if v.minor < 4 { 4 } else { 6 } && op == 65 => info.texcoords |= 1 << n,
                8 | 9 => return Err(Error::Register),
                _ => {}
            }
        }
        Ok(())
    }
}
fn translate(
    words: &[u32],
    layout: u32,
    decl: Option<&crate::declarations::Declaration>,
    points: u32,
    requested: u32,
    t: &mut Text,
    meta: &mut [u32; 72],
) -> Result {
    let mut decoder = Decoder::new(words)?;
    let v = decoder.version;
    // 255 is a version of software processing (vs_2_sw, ps_3_sw).
    if !(matches!((v.major, v.minor), (2, 0 | 1 | 255) | (3, 0 | 255))
        || v.major == 1
            && v.minor <= if v.pixel { 4 } else { 1 })
    {
        return Err(Error::Version);
    }
    let pixel_fog = v.pixel && v.major < 3 && layout & 0x20000 != 0;
    let layout = if pixel_fog { layout & !0x20000 } else { layout };
    if layout != 0
        && layout != 0x10000
        && (v.pixel || !matches!(layout, 0x02 | 0x42 | 0x102 | 0x142))
    {
        return Err(Error::Layout);
    }
    if words.last() != Some(&65535) {
        return Err(Error::Decode);
    }
    let (layout, special) = if v.pixel && layout == 0x10000 {
        (0, true)
    } else {
        (layout, false)
    };
    let mut info = Info::new(v, layout);
    info.fog = pixel_fog || (!v.pixel && v.major < 3 && points & 16 != 0);
    let requested = requested | if info.fog { 1 << 10 } else { 0 };
    if special {
        info.style = unsafe { *addr_of!(STYLE) };
    }
    if v.pixel {
        t.write_str("diagnostic(off, derivative_uniformity);\n")?;
    }
    t.write_str(MATH)?;
    let mut end = 1;
    let mut legacy = Legacy::default();
    let mut inside = 0usize;
    while let Some(i) = decoder.next().map_err(|error| {
        meta[0] = error.at as u32;
        meta[1] = words.get(error.at).copied().unwrap_or_default() & 65535;
        Error::Decode
    })? {
        end = i.at + 1 + ((i.token >> 24) & 15) as usize;
        meta[0] = i.at as u32;
        meta[1] = i.token & 65535;
        let mut i = i;
        if v.major == 1 {
            end = i.at
                + 1
                + i.has_dest as usize
                + i.count as usize
                + i.literal_count as usize
                + (i.token & 65535 == 31) as usize;
            legacy.lower(&mut i, &mut info)?;
        }
        info.inspect(&i)?;
        match i.token & 65535 {
            27 | 38 | 40 | 41 => inside += 1,
            29 | 39 | 43 => inside = inside.saturating_sub(1),
            28 => info.left_early |= inside > 0,
            _ => {}
        }
        if i.token & 65535 == 30 {
            *info.labels.get_mut(info.labelled).ok_or(Error::Limit)? = (index(i.sources[0]), decoder.place());
            info.labelled += 1;
        }
        if matches!(i.token & 65535, 47 | 48 | 81) {
            declaration(t, &i)?;
        }
    }
    // The stream decoder stops at the first END, even if a caller supplied
    // extra words. Only comments are legal between the last operation and END.
    while end < words.len() - 1 && words[end] & 65535 == 65534 {
        end += 1 + ((words[end] >> 16) & 32767) as usize;
    }
    if end != words.len() - 1 {
        return Err(Error::Decode);
    }
    let post = points & 4 != 0;
    // Vertex variants opt into the same style input as pixel variants.
    // Never inherit a previous compilation's sampler modes by default.
    if points & 8 != 0 && decl.is_some() && !v.pixel {
        info.style = unsafe { *addr_of!(STYLE) };
    }
    // The top style byte carries the actual view dimension for a crossed
    // sampler. Consume it before explicit LOD correction reads bits 7 and up.
    // The source declaration remains the cache key for unspecialized draws.
    for &slot in &info.sampler_list[..info.samples] {
        let kind = info.style[slot] >> 24;
        if kind != 0 {
            if kind > 4 || read_as(v, info.sampler[slot]) >> kind & 1 == 0 {
                return Err(Error::Layout);
            }
            info.sampler[slot] = kind;
            info.style[slot] &= 0x00ff_ffff;
        }
    }
    let points = points & !28;
    if points > 2 || (points != 0 && decl.is_none()) {
        return Err(Error::Layout);
    }
    info.points = points;
    if let Some(decl) = decl {
        if v.pixel || layout != 0 {
            return Err(Error::Layout);
        }
        if decl.attribute(9)[1] != 255 {
            return transformed(t, &mut info, decl, post, requested, meta);
        }
        info.layout = u32::MAX;
        for n in 0..16 {
            let at = 40 + info.input_order[n] as usize * 2;
            if info.input[n] != NONE {
                let attr = decl.attribute(info.input[n]);
                info.attributes[n] = attr;
                meta[at..at + 2].copy_from_slice(&attr);
            }
        }
    }
    info.interface()?;
    // In a D3D9 pair the PS can request a semantic that VS did not write.
    // WebGPU requires a matching output even for those default varyings.
    if v.pixel {
        meta[41] = info.explicit_lod;
        meta[40] = info.texcoords << 2;
        for n in 0..16 {
            if info.input[n] != NONE {
                let loc = if v.major <= 2 {
                    n as u32
                } else {
                    location(info.input[n])?
                };
                meta[40] |= 1 << loc;
            }
        }
    } else {
        let written = info.links[..info.linked]
            .iter()
            .filter(|l| l.location < POSITION)
            .fold(0, |mask, l| mask | (1 << l.location));
        if decl.is_none() {
            meta[40] = written;
            meta[41] = info.explicit_lod;
        }
        for loc in 0..32 {
            if requested & !written & (1 << loc) != 0 {
                info.link(31, loc as usize, loc)?;
            }
        }
    }
    header(t, &info, post)?;
    let mut flow = Flow::default();
    let mut legacy = Legacy::default();
    let mut decoder = Decoder::new(words)?;
    // A subroutine is written out at each of its calls, as none calls itself.
    let mut callers = [decoder; 8];
    let mut calls = 0;
    let early = info.left_early;
    let once = |t: &mut Text, calls: usize| match early {
        true => write!(t, "var gone{calls}=false;loop{{\n"),
        false => Ok(()),
    };
    let done = |t: &mut Text| t.write_str(if early { "break;}\n" } else { "" });
    once(t, 0)?;
    while let Some(i) = decoder.next()? {
        meta[0] = i.at as u32;
        meta[1] = i.token & 65535;
        let mut i = i;
        match i.token & 65535 {
            28 if !flow.at_the_end() => {
                writeln!(t, "gone{calls}=true;break;")?;
                continue;
            }
            // The first past the program's own instructions is a subroutine's.
            28 | 30 if calls == 0 => break,
            28 | 30 => {
                if flow.close()? != 25 {
                    return Err(Error::Control);
                }
                done(t)?;
                t.write_str("}\n")?;
                calls -= 1;
                decoder = callers[calls];
                continue;
            }
            25 | 26 => {
                let label = index(i.sources[0]);
                let place = info.labels[..info.labelled].iter().find(|one| one.0 == label)
                    .ok_or(Error::Control)?.1;
                if i.token & 65535 == 26 {
                    condition(t, &info, i.sources[1])?;
                }
                t.write_str("{\n")?;
                flow.open(25)?;
                *callers.get_mut(calls).ok_or(Error::Limit)? = decoder;
                calls += 1;
                once(t, calls)?;
                decoder.goes_to(place);
                continue;
            }
            _ => {}
        }
        let old = v.major == 1 && v.pixel;
        let second = old && i.token & PAIRED != 0;
        if v.major == 1 {
            legacy.lower(&mut i, &mut info)?;
        }
        if !second {
            info.held = None;
        }
        let mut ahead = decoder;
        let first = old && i.has_dest && kind(i.dest) == 0
            && ahead.next()?.is_some_and(|next| next.token & PAIRED != 0);
        if first {
            writeln!(t, "let held{}=r{};", i.at, index(i.dest))?;
        }
        flow.next(t, &info, &i)?;
        if first {
            info.held = Some((index(i.dest), i.at));
        }
        if early && matches!(i.token & 65535, 29 | 39) {
            writeln!(t, "if(gone{calls}){{break;}}")?;
        }
    }
    done(t)?;
    if calls != 0 {
        return Err(Error::Control);
    }
    if flow.pad_count != 0 {
        return Err(Error::Opcode);
    }
    if flow.depth != 0 {
        return Err(Error::Control);
    }
    if v.major == 1 && v.pixel {
        t.write_str("o8_0=r0;\n")?;
    }
    footer(t, &info)?;
    if decl.is_none() {
        meta[42] = info.ints as u32 | ((info.bools as u32) << 8) | ((info.bumps as u32) << 12)
            | if info.beyond { crate::stages::HIGH_READ as u32 } else { 0 };
    }
    meta[0] = info.highest as u32;
    meta[1] = info.samples as u32;
    meta[2] = info.instructions;
    meta[3] = if info.version.pixel {
        info.color_out | ((info.depth as u32) << 16)
    } else {
        info.software_only as u32
    };
    meta[4..8].copy_from_slice(&info.opcodes);
    for (j, &n) in info.sampler_list[..info.samples].iter().enumerate() {
        let declared = info.sampler[n];
        meta[8 + j] = n as u32 | declared << 8 | read_as(info.version, declared) << 16;
    }
    for n in 0..16 {
        if info.input[n] != NONE {
            meta[24 + info.input_order[n] as usize] = info.input[n] | 0x80000000;
        }
    }
    Ok(())
}
pub fn software_vertex() -> bool {
    unsafe { META[3] != 0 }
}
pub fn vertex_inputs() -> [u32; 16] {
    let mut inputs = [0; 16];
    inputs.copy_from_slice(unsafe { &(&*addr_of!(META))[24..40] });
    inputs
}
static mut STYLE: [u32; 16] = [0; 16];
#[no_mangle]
pub extern "C" fn style_input() -> *mut u32 {
    addr_of_mut!(STYLE).cast()
}
#[no_mangle]
pub extern "C" fn token_input() -> *mut u32 {
    addr_of_mut!(INPUT).cast()
}
#[no_mangle]
pub extern "C" fn token_limit() -> usize {
    WORDS
}
#[no_mangle]
pub extern "C" fn wgsl() -> *const u8 {
    addr_of!(OUTPUT).cast()
}
#[no_mangle]
pub extern "C" fn wgsl_meta() -> *const u32 {
    addr_of!(META).cast()
}
#[no_mangle]
pub unsafe extern "C" fn compile_shader(count: usize, layout: u32) -> i32 {
    compile(count, layout, None, 0, 0)
}
#[no_mangle]
pub unsafe extern "C" fn compile_vertex(
    count: usize,
    decl: u32,
    points: u32,
    requested: u32,
) -> i32 {
    let Ok(d) = crate::declarations::declaration(decl) else {
        return -(Error::Layout as i32);
    };
    compile(count, 0, Some(d), points, requested)
}
// A pre-transformed declaration need not have any vertex shader bound.
// Use the same linker, with no shader registers before the viewport.
#[no_mangle]
pub unsafe extern "C" fn compile_transformed(decl: u32, requested: u32) -> i32 {
    let Ok(d) = crate::declarations::declaration(decl) else {
        return -(Error::Layout as i32);
    };
    let meta = &mut *addr_of_mut!(META);
    meta.fill(0);
    let mut text = Text {
        data: &mut *addr_of_mut!(OUTPUT),
        len: 0,
    };
    let version = Version {
        pixel: false,
        major: 3,
        minor: 0,
    };
    let mut info = Info::new(version, u32::MAX);
    match transformed(&mut text, &mut info, d, false, requested, meta) {
        Ok(()) => text.len as i32,
        Err(e) => -(e as i32),
    }
}
#[no_mangle]
pub unsafe extern "C" fn compile_fvf(count: usize, fvf: u32, points: u32, requested: u32) -> i32 {
    let Ok((d, _)) = crate::declarations::from_fvf(fvf) else {
        return -(Error::Layout as i32);
    };
    compile(count, 0, Some(&d), points, requested)
}
unsafe fn compile(
    count: usize,
    layout: u32,
    decl: Option<&crate::declarations::Declaration>,
    points: u32,
    requested: u32,
) -> i32 {
    let meta = &mut *addr_of_mut!(META);
    meta.fill(0);
    if count > WORDS {
        return -(Error::Limit as i32);
    }
    let mut text = Text {
        data: &mut *addr_of_mut!(OUTPUT),
        len: 0,
    };
    let words = &(&*addr_of!(INPUT))[..count];
    match translate(words, layout, decl, points, requested, &mut text, meta) {
        Ok(()) => text.len as i32,
        Err(e) => -(e as i32),
    }
}

// A WebGPU pipeline needs statically typed texture bindings. Emit the sampler
// list only for the ordered views in use. There are up to 4^8 layouts.
// Reuse the translator's output scratch. No shader bytecode or metadata moves.
fn typed_chain(t: &mut Text, count: u32, kinds: u32, raw: u32) -> fmt::Result {
    const TYPES: [&str; 4] = [
        "texture_2d<f32>", "texture_cube<f32>", "texture_3d<f32>", "texture_depth_2d",
    ];
    const READ: [&str; 4] = ["readAt", "cubeAt", "volumeAt", "compareAt"];
    const COORD: [&str; 8] = ["uv", "uv1", "uv2", "uv3", "uv4", "uv5", "uv6", "uv7"];
    let kind = |i: u32| ((kinds >> (2 * i)) & 3) as usize;
    for i in 0..count {
        let view = TYPES[kind(i)];
        let sampler = if kind(i) == 3 && raw & (1 << i) == 0 {
            "sampler_comparison"
        } else {
            "sampler"
        };
        writeln!(t, "@group(1) @binding({}) var typedImage{i}: {view};", 2 * i + 1)?;
        writeln!(t, "@group(1) @binding({}) var typedSampler{i}: {sampler};", 2 * i + 2)?;
    }
    t.write_str("fn typedSamples(v: MixedOut) -> Samples {\n    var tex: Samples;\n")?;
    for i in 0..count {
        let read = if raw & (1 << i) != 0 { "depthAt" } else { READ[kind(i)] };
        let coord = COORD[i as usize];
        writeln!(t,
            "    tex[{}] = {read}(typedImage{i},typedSampler{i},{i}u,v.{coord},tex[{i}]);",
            i + 1)?;
    }
    t.write_str("    return tex;
}
@fragment fn shadeTyped(v: MixedOut) -> PixelResult {
    return fixedResult(combineMany(v,typedSamples(v)));
}
@fragment fn post_shadeTyped(i: ProgramOut) -> PixelResult {
    let v = postMany(i);
    return fixedResult(combineMany(v,typedSamples(v)));
}
")
}

// The fixed stages' text an entry of theirs reaches, its name in `token_input` and `bytes` long:
// with a chain of them for `level` 1, and with more than two reads for 2, which `reads` types as
// the draw's `second_stage` does where they are not all of two dimensions. In `wgsl`: how long.
#[no_mangle]
pub unsafe extern "C" fn compile_fixed(level: u32, reads: u32, shape: u32, bytes: usize,
    blend: u32) -> i32 {
    let (count, kinds, raw) = (reads & 15, reads >> 5 & 0xffff, reads >> 21);
    let name = core::slice::from_raw_parts(addr_of!(INPUT).cast::<u8>(), bytes.min(64));
    let (Ok(entry), Some(shape)) = (core::str::from_utf8(name), crate::combiner::shape(shape)) else {
        return crate::INVALID;
    };
    if kinds | raw != 0 && (!(1..=8).contains(&count) || kinds >> (2 * count) != 0 || raw >> count != 0
        || (0..count).any(|i| raw & (1 << i) != 0 && (kinds >> (2 * i)) & 3 != 3))
    {
        return crate::INVALID;
    }
    // All of it is put together in one half, and what is reached goes to the other.
    let (data, whole) = (*addr_of_mut!(OUTPUT)).split_at_mut(BYTES / 2);
    let mut all = Text { data: whole, len: 0 };
    let mut out = Text { data, len: 0 };
    let made = crate::reached::sections(&mut all, crate::SHADER, level)
        .and_then(|()| if blend & 1 == 0 { Ok(()) } else {
            crate::reached::sections(&mut all, crate::BLEND, level)
        })
        .and_then(|()| if kinds == 0 { Ok(()) } else { typed_chain(&mut all, count, kinds, raw) })
        .and_then(|()| crate::combiner::text(&mut all, &shape))
        .and_then(|()| {
            for (bit, using) in [(1, "blend"), (2, "indexed"), (4, "tween")] {
                if blend & bit != 0 {
                    crate::reached::mark(&mut all.data[..all.len], using, blend >> 8);
                }
            }
            let whole = core::str::from_utf8(&all.data[..all.len]).map_err(|_| fmt::Error)?;
            crate::reached::write(&mut out, whole, entry)
        });
    match made {
        Ok(()) => out.len as i32,
        Err(_) => crate::FULL,
    }
}

/// The entry of the fixed stages a vertex goes through: by what it carries alone, 0, or the whole of
/// them: 1, for more than two reads 2, for a program's pixels 3.
#[no_mangle]
pub unsafe extern "C" fn vertex_entry(key: u32, fvf: u32, stage: u32) -> usize {
    let (plain, screen) = (key & 0x100_0000 != 0, key & 16 != 0);
    say(match (stage, fvf & 16 != 0, fvf & 128 != 0) {
        (1, ..) => "textured",
        (2, ..) => "texturedMany",
        (3, ..) => "fixedForPixel",
        (_, true, false) => if plain { "plainNormal" } else { "modelNormal" },
        (_, true, true) => if plain { "plainNormalSpec" } else { "modelNormalSpec" },
        (_, false, false) => match (plain, screen) {
            (true, true) => "screenPlain",
            (true, false) => "plain",
            (false, true) => "screen",
            _ => "model",
        },
        (_, false, true) => match (plain, screen) {
            (true, true) => "screenPlainSpec",
            (true, false) => "plainSpec",
            (false, true) => "screenSpec",
            _ => "modelSpec",
        },
    })
}

// A text for the one who calls, where a shader's would be.
pub unsafe fn say(text: &str) -> usize {
    (&mut (*addr_of_mut!(OUTPUT)))[..text.len()].copy_from_slice(text.as_bytes());
    text.len()
}
