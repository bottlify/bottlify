/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// What the fixed stages do to a pixel, as the text of the shader that does it. Decided by numbers
// in one shader for all, every pixel of every draw paid for each operation there is.
use crate::translate::Text;
use core::fmt::{self, Write};
use core::ptr::{addr_of, addr_of_mut};

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Read {
    // The sampler's state, without its anisotropy and its finest level.
    pub bits: u32,
    // Mirrored once by axis, and bit 3: a colour key.
    pub mirror: u32,
    // BUMPENVMAP or BUMPENVMAPLUMINANCE of the stage before, or 0.
    pub bump: u32,
    // Bit 0: divided by its last coordinate. Above: the vertex shader's output it takes.
    pub coordinate: u32,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Stage {
    pub color: u32,
    pub alpha: u32,
    // Which of the reads, from 1, or 0.
    pub read: u32,
    pub temp: bool,
}
// All of a draw's state that its pixels' shader is written by.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Shape {
    pub output: u32,
    pub flags: u32,
    pub fog: u32,
    pub alpha_func: u32,
    pub count: usize,
    // The constants lie with the stages of a chain, or where the two of a short one have them.
    pub chain: bool,
    pub reads: [Read; 8],
    pub stages: [Stage; 8],
}
impl Shape {
    pub const NONE: Self = Self {
        output: 0, flags: 0, fog: 0, alpha_func: 8, count: 0, chain: false,
        reads: [Read { bits: 0, mirror: 0, bump: 0, coordinate: 0 }; 8],
        stages: [Stage { color: 0, alpha: 0, read: 0, temp: false }; 8],
    };
    fn hash(&self) -> usize {
        let mut h = 0u32;
        let mut mix = |v: u32| h = (h.rotate_left(5) ^ v).wrapping_mul(0x9e37_79b1);
        mix(self.output | self.flags << 8 | self.fog << 16 | self.alpha_func << 20);
        mix(self.count as u32 | (self.chain as u32) << 8);
        for r in &self.reads {
            mix(r.bits);
            mix(r.mirror | r.bump << 8 | r.coordinate << 16);
        }
        for s in &self.stages[..self.count] {
            mix(s.color);
            mix(s.alpha);
            mix(s.read | (s.temp as u32) << 8);
        }
        (h >> 16) as usize
    }
}

// Each shape met has a number, which a pipeline is found by and its text asked for. A table that
// fills is begun again, and the numbers go on.
const SLOTS: usize = 1024;
struct Shapes {
    held: [(u32, Shape); SLOTS],
    count: usize,
    // One less than the number of the first.
    before: u32,
}
// Nothing but zeros, or the whole table is written out in the module's file.
const FREE: (u32, Shape) = (0, Shape { alpha_func: 0, ..Shape::NONE });
static mut SHAPES: Shapes = Shapes { held: [FREE; SLOTS], count: 0, before: 0 };

pub unsafe fn number(shape: &Shape) -> u32 {
    let all = &mut *addr_of_mut!(SHAPES);
    if all.count == SLOTS * 3 / 4 {
        all.held.fill(FREE);
        all.count = 0;
        all.before += SLOTS as u32;
    }
    let mut at = shape.hash() % SLOTS;
    while all.held[at].0 != 0 {
        if all.held[at].1 == *shape {
            return all.held[at].0;
        }
        at = (at + 1) % SLOTS;
    }
    all.count += 1;
    let number = all.before + 1 + at as u32;
    all.held[at] = (number, *shape);
    number
}
pub unsafe fn live(number: u32) -> bool {
    number > (*addr_of!(SHAPES)).before
}

fn argument(t: &mut Text, name: char, bits: u32, read: u32) -> fmt::Result {
    write!(t, "let {name}=")?;
    if bits & 16 != 0 {
        t.write_str("(vec4f(1.0)-")?;
    }
    match bits & 15 {
        1 => t.write_str("current")?,
        2 => write!(t, "tex[{read}]")?,
        3 => t.write_str("tint")?,
        4 => t.write_str("input.specular")?,
        5 => t.write_str("temp")?,
        6 => t.write_str("constant")?,
        _ => t.write_str("input.color")?,
    }
    if bits & 16 != 0 {
        t.write_char(')')?;
    }
    t.write_str(if bits & 32 != 0 { ".aaaa;" } else { ";" })
}
// One channel's operation, `into` the variable of that name.
fn operation(t: &mut Text, into: &str, word: u32, read: u32) -> fmt::Result {
    t.write_char('{')?;
    for (i, name) in ['a', 'b', 'c'].into_iter().enumerate() {
        if used(word & 255 | 0xff << (8 * (i + 1))) > 255 {
            argument(t, name, word >> (8 * (i + 1)) & 63, read)?;
        }
    }
    write!(t, "{into}=saturate(")?;
    match word & 255 {
        2 => t.write_str("a"),
        3 => t.write_str("b"),
        4 => t.write_str("a*b"),
        5 => t.write_str("2.0*a*b"),
        6 => t.write_str("4.0*a*b"),
        7 => t.write_str("a+b"),
        // Bias the first operand before adding the second. Rounding the sum first changes the side
        // of a half-LSB tie on normalized targets.
        8 => t.write_str("fma(a,vec4f(1.0),vec4f(-0.5))+b"),
        9 => t.write_str("(fma(a,vec4f(1.0),vec4f(-0.5))+b)*2.0"),
        10 => t.write_str("a-b"),
        11 => t.write_str("a+b-a*b"),
        12 => t.write_str("mix(b,a,input.color.a)"),
        13 => write!(t, "mix(b,a,tex[{read}].a)"),
        14 => t.write_str("mix(b,a,tint.a)"),
        15 => write!(t, "a+(1.0-tex[{read}].a)*b"),
        16 => t.write_str("mix(b,a,current.a)"),
        18 => t.write_str("a+a.a*b"),
        19 => t.write_str("a.aaaa+a*b"),
        20 => t.write_str("a+(1.0-a.a)*b"),
        21 => t.write_str("a.aaaa+(1.0-a)*b"),
        24 => t.write_str("vec4f(4.0*dot(a.rgb-vec3f(0.5),b.rgb-vec3f(0.5)))"),
        25 => t.write_str("c+a*b"),
        26 => t.write_str("mix(b,a,c)"),
        _ => t.write_str("current"),
    }?;
    t.write_str(");}\n")
}

pub fn text(t: &mut Text, shape: &Shape) -> fmt::Result {
    writeln!(t, "const kOutput={}u;const kFlags={}u;const kFog={}u;const kAlphaFunc={}u;",
        shape.output, shape.flags, shape.fog, shape.alpha_func)?;
    t.write_str("const kReads=array<vec4u,8>(")?;
    for r in &shape.reads {
        write!(t, "vec4u({}u,{}u,{}u,{}u),", r.bits, r.mirror, r.bump, r.coordinate)?;
    }
    t.write_str(");
fn stages(input: TexturedOut, tex: Samples) -> vec4f {
var current=input.color;var temp=vec4f(0.0);var color=current;var alpha=current;
let tint=unpack4x8unorm(g.stage.w).bgra;
")?;
    for (i, s) in shape.stages[..shape.count].iter().enumerate() {
        // A bump moves the next stage's coordinates and leaves the registers.
        if matches!(s.color & 255, 22 | 23) {
            continue;
        }
        t.write_str("{let constant=unpack4x8unorm(")?;
        if shape.chain {
            write!(t, "g.combiners[{i}].z")?;
        } else {
            t.write_str(if i == 0 { "g.options.x" } else { "g.second.z" })?;
        }
        t.write_str(").bgra;\n")?;
        operation(t, "color", s.color, s.read)?;
        // DOTPRODUCT3 owns the alpha channel too, irrespective of ALPHAOP.
        let dot = s.color & 255 == 24;
        if !dot {
            operation(t, "alpha", s.alpha, s.read)?;
        }
        writeln!(t, "{}={};}}", if s.temp { "temp" } else { "current" },
            if dot { "color" } else { "vec4f(color.rgb,alpha.a)" })?;
    }
    t.write_str("return current;\n}\n")
}

// The shape of a number, 0 for none's.
pub unsafe fn shape(number: u32) -> Option<Shape> {
    if number == 0 {
        return Some(Shape::NONE);
    }
    (*addr_of!(SHAPES)).held.iter().find(|one| one.0 == number).map(|one| one.1)
}

// A shape's own words, by which its text is made again where its number is another's: in the next
// run, or in another build. Each field in its order.
pub const SHAPE_WORDS: usize = 6 + 8 * 4 + 8 * 4;
impl Shape {
    pub fn words(&self) -> [u32; SHAPE_WORDS] {
        let mut words = [0; SHAPE_WORDS];
        words[..6].copy_from_slice(&[self.output, self.flags, self.fog, self.alpha_func,
            self.count as u32, self.chain as u32]);
        let (reads, stages) = words[6..].split_at_mut(8 * 4);
        for (to, r) in reads.chunks_exact_mut(4).zip(&self.reads) {
            to.copy_from_slice(&[r.bits, r.mirror, r.bump, r.coordinate]);
        }
        for (to, t) in stages.chunks_exact_mut(4).zip(&self.stages) {
            to.copy_from_slice(&[t.color, t.alpha, t.read, t.temp as u32]);
        }
        words
    }
    // None where no draw could have asked for it: a list of another machine may say anything.
    pub fn of(w: &[u32; SHAPE_WORDS]) -> Option<Self> {
        let mut s = Self { output: w[0], flags: w[1], fog: w[2], alpha_func: w[3],
            count: w[4] as usize, chain: w[5] != 0, ..Self::NONE };
        for (r, from) in s.reads.iter_mut().zip(w[6..38].chunks_exact(4)) {
            *r = Read { bits: from[0], mirror: from[1], bump: from[2], coordinate: from[3] };
        }
        for (t, from) in s.stages.iter_mut().zip(w[38..].chunks_exact(4)) {
            *t = Stage { color: from[0], alpha: from[1], read: from[2], temp: from[3] != 0 };
        }
        (s.count <= 8 && s.stages.iter().all(|t| t.read <= 8)).then_some(s)
    }
}

// A stage's operation with the arguments it reads alone, or equal shaders differ in the rest.
pub fn used(word: u32) -> u32 {
    word & match word & 255 {
        2 => 0xffff,
        3 => 0xff_00ff,
        25 | 26 => u32::MAX,
        4..=16 | 18..=21 | 24 => 0xff_ffff,
        _ => 0xff,
    }
}
