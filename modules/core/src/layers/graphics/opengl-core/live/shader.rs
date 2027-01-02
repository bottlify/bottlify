/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// A bounded ARB1.0 -> WGSL translator for the demo. Program text is never
// spliced into WGSL. Registers have numeric names and literals are parsed
// into the uniform gather list. Build the interface while emitting each stage.
use super::*;
use alloc::{boxed::Box, format, string::String, vec::Vec};
use shader_language::wgsl::texture_type;

struct Shader<'a> {
    state: &'a State,
    slots: &'a mut [u32],
    code: String,
    count: usize,
    /// How a vec4 of the gather list is read, up to its number.
    uniforms: &'static str,
    /// What the uniforms start with where a program of GLSL has its own: the structure's head.
    head: String,
    /// The sampler of a program of GLSL each texture slot is, where it is one's.
    names: [Option<usize>; TEXTURES],
    line: u32,
}
trait Token {
    fn put(self, w: &mut Shader) -> Option<()>;
}
impl Token for &str {
    fn put(self, w: &mut Shader) -> Option<()> {
        w.code.push_str(self);
        Some(())
    }
}
impl Token for usize {
    fn put(self, w: &mut Shader) -> Option<()> {
        if self >= 10 {
            (self / 10).put(w)?;
        }
        w.code.push((b'0' + (self % 10) as u8) as char);
        Some(())
    }
}
macro_rules! add {
    ($w:expr, $($x:expr),+ $(,)?) => {{ $(Token::put($x,$w)?;)+ }};
}

include!("glsl_wgsl.rs");
include!("assembly_wgsl.rs");

// Of a sampled unit's word: what samples it takes a comparison, where the texture asks for one.
pub(super) const COMPARES: u32 = 128;
/// The unit is said in the word, be it 0: a sampler of GLSL's.
pub(super) const NAMED: u32 = 64;

/// Where a word has what its texture is, as `texture::binding` numbers that.
pub(super) const TARGET: u32 = 28;

pub(super) fn target(word: u32) -> usize {
    (word >> TARGET) as usize
}

/// What numbers a sampler reads (`texels::numbers`), past the key too.
pub(super) const NUMBERS: u32 = 26;

pub(super) fn numbers(word: u32) -> u32 {
    word >> NUMBERS & 3
}

pub(super) fn unit_of(slot: usize, word: u32) -> usize {
    if word & 0x7c == 0 { slot } else { (word >> 2 & 15) as usize }
}

/// A shadow sampler of GLSL's.
pub(super) fn shadow(word: u32) -> bool {
    word & (NAMED | COMPARES) == NAMED | COMPARES
}

/// What a pipeline is made for of the texture at a unit, which a slot's word says above 8 bits.
pub(super) fn key(s: &State, unit: usize, word: u32) -> u32 {
    if shadow(word) {
        // It compares whatever the texture's mode is, as GL leaves that open.
        let id = s[texture::binding(unit, target(word))] as usize;
        return texture::COMPARE_KEY | if word & COARSE == 0 { 0 } else {
            unsafe { texture::coarse_key(s, unit, id) }
        };
    }
    if texture::numbers(s, s[texture::binding(unit, target(word))] as usize) != numbers(word) {
        return 0;
    }
    texture::sample_key(s, unit, target(word), word & COMPARES != 0)
}

/// A slot's word with what its pipeline is made for of the texture: eighteen bits of the key above
/// eight, and one past them in the word's second.
pub(super) fn keyed(word: u32, key: u32) -> u32 {
    word | (key & texture::KEY_BITS) << 8 | (key >> 18) << 1
}

/// Of a shadow sampler's word: it compares at levels the shader names.
pub(super) const COARSE: u32 = 2;

pub(super) fn made_for(word: u32) -> u32 {
    word >> 8 & texture::KEY_BITS | if shadow(word) { 0 } else { (word >> 1 & 1) << 18 }
}

impl Shader<'_> {
    fn slot(&mut self, data: [u32; 5]) -> Option<usize> {
        for k in 0..self.count {
            if self.slots[VECTORS_AT + 5 * k..][..5] == data {
                return Some(k);
            }
        }
        let k = self.count;
        if k >= VECTORS {
            return None;
        }
        self.slots[VECTORS_AT + 5 * k..][..5].copy_from_slice(&data);
        self.count += 1;
        Some(k)
    }
    /// Four words of the state from `src` on, `stride` apart: with 0 one word in every lane.
    fn uniform(&mut self, src: usize, stride: u32) -> Option<()> {
        let k = self.slot([src as u32, stride, 0, 0, 0])?;
        add!(self, self.uniforms, k, "]");
        Some(())
    }
    fn matrix(&mut self, src: usize) -> Option<()> {
        add!(self, "mat4x4f(");
        for col in 0..4 {
            if col != 0 {
                add!(self, ",");
            }
            self.uniform(src + col * 4, 1)?;
        }
        add!(self, ")");
        Some(())
    }
    fn attr(&mut self, k: usize) -> Option<()> {
        let size = self.state[ATTR + k * 8 + 3];
        if k == 5 {
            if size == 0 {
                add!(self, "vec4f(");
                self.uniform(fog::PARAM, 1)?;
                add!(self, ".w)");
            } else {
                add!(self, "vec4f(v.a5", if size == 1 { "" } else { ".x" }, ",0.,0.,1.)");
            }
            return Some(());
        }
        match size {
            4 => add!(self, "v.a", k),
            3 => add!(self, "vec4f(v.a", k, ",1.)"),
            2 => add!(self, "vec4f(v.a", k, ",0.,1.)"),
            1 => add!(self, "vec4f(v.a", k, ",0.,0.,1.)"),
            0 if k == 4 => self.uniform(SECONDARY, 1)?,
            0 if k == 3 => self.uniform(COLOR, 1)?,
            0 if k == 2 => self.uniform(CURRENT_NORMAL, 1)?,
            0 if (8..16).contains(&k) => self.uniform(CURRENT_UV + (k - 8) * 4, 1)?,
            0 if matches!(k, 1 | 6 | 7) => self.uniform(vao::CURRENT_BASE + k * 4, 1)?,
            0 => add!(self, "vec4f(0.,0.,0.,1.)"),
            _ => return None,
        }
        Some(())
    }
    fn texture(&mut self, k: usize, logical: usize, cube: bool) -> Option<()> {
        self.unit(k, logical, cube as usize, 0)
    }
    // A unit a depth may be compared in as it is read: whether it is now.
    fn shadow(&mut self, k: usize, logical: usize) -> Option<bool> {
        self.unit(k, logical, 0, COMPARES)?;
        Some(self.slots[TEXTURES_AT + k] >> 8 & texture::COMPARE_KEY != 0)
    }
    /// `target` as `texture::binding` numbers it.
    fn unit(&mut self, k: usize, logical: usize, target: usize, compares: u32) -> Option<()> {
        let kind = 1 | (target as u32) << TARGET | compares;
        let was = self.slots[TEXTURES_AT + k];
        let taken = was != 0 && was & (15 << TARGET | 1 | COMPARES) != kind;
        if taken || self.names[k].is_some() {
            return None;
        }
        let key = key(self.state, logical, kind);
        let high = if logical >= 8 { (logical as u32) << 2 } else { 0 };
        self.slots[TEXTURES_AT + k] = kind | high | (key << 8);
        if key != 0 {
            add!(self, "channels", k, "(");
        }
        Some(())
    }
    fn sampled(&mut self, k: usize) -> Option<()> {
        if self.slots[TEXTURES_AT + k] >> 8 & texture::KEY_BITS != 0 {
            add!(self, ")");
        }
        Some(())
    }
    fn position(&mut self) -> Option<()> {
        add!(self, "o.position=");
        self.matrix(MVP)?;
        add!(self, "*");
        self.attr(0)?;
        add!(self, ";\n");
        Some(())
    }
    fn combine(&mut self, k: usize, alpha: bool) -> Option<()> {
        let t = UNITS + 32 * k;
        let op = self.state[t + 4 + alpha as usize];
        let name = if alpha { "a" } else { "r" };
        let n = match op {
            0x1e01 => 1,
            0x8575 => 3,
            _ => 2,
        };
        for j in 0..n {
            add!(self, "let ", name, j, "=");
            let source = self.state[t + 8 + 3 * alpha as usize + j];
            let operand = self.state[t + 14 + 3 * alpha as usize + j];
            if operand & 1 != 0 {
                add!(self, "(1.-");
            }
            match source {
                0x1702 => add!(self, "x", k),
                0x8576 => self.uniform(t + 20, 1)?,
                0x8577 => add!(self, "v.color"),
                0x8578 => add!(self, "col"),
                0x84c0..=0x84c3 => {
                    let unit = (source - 0x84c0) as usize;
                    if self.state[UNITS + 32 * unit + 2] == 0 {
                        return None;
                    }
                    add!(self, "x", unit);
                }
                _ => return None,
            }
            add!(
                self,
                if alpha {
                    ".a"
                } else if operand >= 0x302 {
                    ".aaa"
                } else {
                    ".rgb"
                }
            );
            if operand & 1 != 0 {
                add!(self, ")");
            }
            add!(self, ";");
        }
        add!(self, if alpha { "let ca=(" } else { "let cr=(" });
        match op {
            0x1e01 => add!(self, name, "0"),
            0x2100 => add!(self, name, "0*", name, "1"),
            0x104 => add!(self, name, "0+", name, "1"),
            0x8574 => add!(self, name, "0+", name, "1-0.5"),
            0x8575 => add!(self, "mix(", name, "1,", name, "0,", name, "2)"),
            0x84e7 => add!(self, name, "0-", name, "1"),
            0x86ae | 0x86af => add!(self, "vec3f(4.*dot(r0-vec3f(0.5),r1-vec3f(0.5)))"),
            _ => return None,
        }
        add!(
            self,
            ")*",
            self.state[t + 6 + alpha as usize] as usize,
            ".0;"
        );
        Some(())
    }
    /// The fragment's colour held from nought to one, where its targets have it so.
    fn hold(&mut self) -> Option<()> {
        if framebuffer::clamps(self.state) {
            add!(self, "col=clamp(col,vec4f(0.),vec4f(1.));");
        }
        Some(())
    }
    fn environment(&mut self, k: usize) -> Option<()> {
        let t = UNITS + 32 * k;
        // The GL base format controls which components participate.
        let kind = self.state[t + 28];
        add!(self, "{let tc=x", k, ";");
        match self.state[t + 3] {
            0x8570 => {
                self.combine(k, false)?;
                if self.state[t + 4] == 0x86af {
                    add!(self, "let ca=cr.x;");
                } else {
                    self.combine(k, true)?;
                }
                add!(self, "col=vec4f(cr,ca);");
                self.hold()?;
            }
            0x2101 => {
                if kind == 2 {
                    add!(self, "col=vec4f(tc.rgb,col.a);");
                } else {
                    add!(self, "col=vec4f(mix(col.rgb,tc.rgb,tc.a),col.a);");
                }
            }
            mode => {
                if mode == 0xbe2 {
                    add!(self, "let ec=");
                    self.uniform(t + 20, 1)?;
                    add!(self, ";");
                }
                add!(self, "col=vec4f(");
                if kind == 1 {
                    add!(self, "col.rgb");
                } else {
                    add!(
                        self,
                        match mode {
                            0x1e01 => "tc.rgb",
                            0x2100 => "col.rgb*tc.rgb",
                            0x104 => "min(col.rgb+tc.rgb,vec3f(1.))",
                            0xbe2 => "mix(col.rgb,ec.rgb,tc.rgb)",
                            _ => return None,
                        }
                    );
                }
                add!(
                    self,
                    ",",
                    match (kind, mode) {
                        (2, _) => "col.a",
                        (_, 0x1e01) => "tc.a",
                        (3, 0xbe2) => "mix(col.a,ec.a,tc.a)",
                        (3, 0x104) => "min(col.a+tc.a,1.)",
                        _ => "col.a*tc.a",
                    },
                    ");"
                );
            }
        }
        add!(self, "}");
        Some(())
    }

    // Only the active lights occupy the packed uniform stream. Their
    // addresses are static for a pipeline. Property edits don't recompile it.
    fn illumination(&mut self) -> Option<()> {
        let s = self.state;
        let mut start = None;
        for i in 0..8 {
            if lighting::lights(s) & (1 << i) != 0 {
                for j in 0..6 {
                    let at = lighting::LIGHTS + i * 24 + j * 4;
                    let k = self.slot([at as u32, 1, 0, 0, 0])?;
                    start.get_or_insert(k);
                }
            }
        }
        add!(
            self,
            r#"
fn unitVec(v:vec3f)->vec3f {
    let n=length(v);
    return select(vec3f(0.),v/n,n>0.);
}
fn power(x:f32,e:f32)->f32 {
    if(e==0.){return 1.;}
    if(x<=0.){return 0.;}
    return pow(x,e);
}
struct Illumination { base:vec4f, shine:vec3f }
fn shade(eye:vec3f,n:vec3f,a:vec4f,d:vec4f,spec:vec4f,em:vec4f,exponent:f32)->Illumination{
    var total=em.rgb+a.rgb*"#
        );
        self.uniform(lighting::GLOBAL, 1)?;
        add!(self, ".rgb;var shine=vec3f(0.);");
        if let Some(base) = start {
            add!(
                self,
                "let viewer=",
                if lighting::local(s) {
                    "unitVec(-eye)"
                } else {
                    "vec3f(0.,0.,1.)"
                },
                ";",
                "for(var i=0u;i<",
                lighting::lights(s).count_ones() as usize,
                "u;i++){let b=",
                base,
                "u+6u*i;",
                r#"
        let p="#, self.uniforms, r#"b+3u];
        let cone="#, self.uniforms, r#"b+4u];
        let controls="#, self.uniforms, r#"b+5u];
        var l=unitVec(p.xyz);
        var scale=1.;
        if(p.w!=0.){
            let delta=p.xyz/p.w-eye;
            let dist=length(delta);
            l=unitVec(delta);
            scale=1./(controls.y+dist*(controls.z+controls.w*dist));
        }
        if(controls.x > -1.5){
            let facing=-dot(l,cone.xyz);
            scale*=select(power(max(0.,facing),cone.w),0.,facing<controls.x);
        }
        let cosine=max(dot(l,n),0.);
        total+=scale*("#, self.uniforms, r#"b].rgb*a.rgb+cosine*"#, self.uniforms,
                r#"b+1u].rgb*d.rgb);
        if(cosine>0.){
            let halfway=unitVec(l+viewer);
            shine+=scale*power(max(0.,dot(n,halfway)),exponent)*"#,
                self.uniforms,
                r#"b+2u].rgb*spec.rgb;
        }
    }
"#
            );
        }
        if !lighting::separate(s) {
            add!(self, "total+=shine;");
        }
        add!(self,"return Illumination(clamp(vec4f(total,d.a),vec4f(0.),vec4f(1.)),clamp(shine,vec3f(0.),vec3f(1.)));}\n");
        Some(())
    }
    fn lit_vertex(&mut self) -> Option<()> {
        let s = self.state;
        add!(self, "let eyePos=");
        self.matrix(MV)?;
        add!(self, "*");
        self.attr(0)?;
        add!(
            self,
            ";let eye=eyePos.xyz/select(eyePos.w,1.,eyePos.w==0.);let normalInput=mat3x3f("
        );
        for i in 0..3 {
            if i > 0 {
                add!(self, ",");
            }
            self.uniform(lighting::NORMAL + 4 * i, 1)?;
            add!(self, ".xyz");
        }
        add!(self, ")*");
        self.attr(2)?;
        add!(
            self,
            ".xyz;let n=",
            if lighting::normalise(s) {
                "unitVec(normalInput)"
            } else {
                "normalInput"
            },
            ";let currentColor=o.color;"
        );
        for back in [false, true] {
            if back && !lighting::two(s) {
                break;
            }
            let base = if back {
                lighting::BACK_MAT
            } else {
                lighting::FRONT_MAT
            };
            let mask = lighting::tracks(s, back);
            add!(
                self,
                "{let lightResult=shade(eye,",
                if back { "-n," } else { "n," }
            );
            for j in 0..4 {
                if mask & (1 << j) != 0 {
                    add!(self, "currentColor");
                } else {
                    self.uniform(base + 4 * j, 1)?;
                }
                add!(self, ",");
            }
            self.uniform(base + 16, 1)?;
            add!(
                self,
                ".x);o.",
                if back { "backColor" } else { "color" },
                "=lightResult.base;"
            );
            if lighting::separate(s) {
                add!(
                    self,
                    "o.",
                    if back { "backShine" } else { "shine" },
                    "=lightResult.shine;"
                );
            }
            add!(self, "}\n");
        }
        Some(())
    }

    fn fog_factor(&mut self, mode: u32) -> Option<()> {
        match mode {
            0x2601 => add!(self, "(pFog.z-cFog)/max(pFog.z-pFog.y,1e-6)"),
            0x800 => add!(self, "exp(-pFog.x*cFog)"),
            0x801 => add!(self, "exp(-(pFog.x*cFog)*(pFog.x*cFog))"),
            _ => return None,
        }
        Some(())
    }

    fn build(&mut self, vp: Option<&Program>, fp: Option<&Program>) -> Option<()> {
        if self.state[PIPE + 7] & raster::PIXELS != 0 {
            return self.pixels();
        }
        if self.state[PIPE + 7] & raster::FIXED != 0 {
            (self.code, self.count) = glsl::write_fixed(self.state);
            self.slots[COUNT_AT] = self.count as u32;
            return Some(());
        }
        if second_source(self.state) { add!(self, "enable dual_source_blending;\n"); }
        add!(self, "diagnostic(off,derivative_uniformity);\n");
        let program = self.language()?;
        let program = program.as_ref();
        if program.is_some_and(|one| one.counted(self.state).is_some()) {
            self.code.insert_str(0, "enable primitive_index;\n");
        }
        if self.state[PIPE + 7] & raster::CAPTURES != 0 {
            self.language_capture(program?)?;
            return self.declare(program);
        }
        if self.state[PIPE + 7] & raster::GEOMETRY != 0 {
            self.language_geometry(program?)?;
            return self.declare(program);
        }
        if self.state[PIPE + 7] & raster::CONTROL != 0 {
            self.language_control(program?)?;
            return self.declare(program);
        }
        if self.state[PIPE + 7] & raster::EVALUATION != 0 {
            self.language_evaluation(program?)?;
            return self.declare(program);
        }
        if program.is_some_and(|one| one.compute.is_some()) {
            self.language_compute(program?)?;
            return self.declare(program);
        }
        let through = program.is_some_and(|one| one.through);
        if through && self.state[PIPE + 7] & raster::TESSELLATED == 0 {
            add!(self, "@group(1) @binding(0) var<storage,read> gsVertices:array<vec4u>;\n");
        }
        let glsl_v = through || program.is_some_and(|one| one.vertex.is_some());
        let glsl_f = program.is_some_and(|one| one.fragment.is_some());
        let whole = program.filter(|one| one.whole());
        let asks = |name| program.is_some_and(|one| one.asks(name));
        add!(self, "struct Attr{");
        let fixed_v = !glsl_v && vp.is_none();
        let fixed_f = !glsl_f && fp.is_none();
        let mut loc = 0usize;
        for i in 0..16 {
            let size = self.state[ATTR + i * 8 + 3] as usize;
            if size > 0 {
                add!(self, "@location(", loc, ") a", i, ":", ["f32", "vec2f", "vec3f", "vec4f"][size - 1], ",");
                loc += 1;
            }
        }
        if loc == 0 || glsl_v {
            add!(self, "@builtin(instance_index) instance:u32,");
        }
        add!(self, "}\nstruct Link{@builtin(position) position:vec4f,");
        if let Some(one) = whole {
            for (k, field) in one.fields.iter().enumerate() {
                add!(self, "@location(", k, ") ", field.interpolate, "i", k, ":", &*field.ty, ",");
            }
        } else {
            add!(
                self,
                "@location(0) ",
                if self.state[FLAGS] & FLAT != 0 {
                    "@interpolate(flat) "
                } else {
                    ""
                },
                "color:vec4f,"
            );
            for i in 0..8 {
                add!(self, "@location(", i + 1, ") t", i, ":vec4f,");
            }
        }
        // A shader is clipped by the distances it writes, or by those of the vertex it writes for
        // them; one that writes neither leaves them undefined (2.1 section 2.12).
        let clips = program.filter(|one| one.clips());
        let planes = if fixed_v || vp.is_some_and(|one| one.invariant) || clips.is_some() {
            self.state[generation::MASK]
        } else {
            0
        };
        if planes != 0 {
            let at = whole.map_or(14, |one| one.fields.len());
            add!(self, "@location(", at, ") clipLow:vec4f,");
            if planes & 48 != 0 {
                add!(self, "@location(", at + 1, ") clipHigh:vec2f,");
            }
        }
        let lit = fixed_v && lighting::active(self.state);
        let writes = |to: fn(&To) -> bool| vp.is_some_and(|one| one.writes(to));
        let reads = |from: fn(&Register) -> bool| fp.is_some_and(|one| one.reads(from));
        let two = writes(|to| matches!(to, To::Colour { back: true, .. }))
            && glsl::two_sided(self.state);
        let back = two || (lit && lighting::two(self.state));
        let shine = lit && lighting::separate(self.state);
        let sum = self.state[FLAGS] & COLOR_SUM != 0;
        let second = reads(|from| matches!(from, Register::Colour { second: true }))
            || asks("gl_SecondaryColor");
        let extra = whole.is_none()
            && ((!shine && (sum || second)) || writes(|to| matches!(to, To::Colour { back: false, second: true })));
        let qualifier = if self.state[FLAGS] & FLAT != 0 {
            "@interpolate(flat) "
        } else {
            ""
        };
        if extra {
            add!(self, "@location(13) ", qualifier, "extra:vec4f,");
        }
        if back {
            add!(self, "@location(10) ", qualifier, "backColor:vec4f,");
        }
        if shine {
            add!(self, "@location(11) ", qualifier, "shine:vec3f,");
            if back {
                add!(self, "@location(12) ", qualifier, "backShine:vec3f,");
            }
        }
        let fog = self.state[FLAGS] & fog::ON != 0 && fixed_f;
        let writes_coord = writes(|to| *to == To::Fog);
        let raw = reads(|from| *from == Register::Fog)
            || fp.is_some_and(|one| one.fog.is_some())
            || asks("gl_FogFragCoord");
        if fog || raw {
            add!(self, "@location(9) fog:f32,");
        }
        add!(self, "}\n");
        if lit {
            self.illumination()?;
        }
        let points = self.state[PIPE + 7] & 8 != 0;
        add!(
            self,
            "@vertex fn vertexMain(v:Attr",
            if points || glsl_v {
                ",@builtin(vertex_index) corner:u32"
            } else {
                ""
            },
            ")->Link{var o:Link;\n"
        );
        if extra && !glsl_v {
            add!(self, "o.extra=");
            self.attr(4)?;
            add!(self, ";");
        }
        if let Some(one) = program.filter(|_| glsl_v) {
            if extra {
                let written = one.vertex_writes("gl_FrontSecondaryColor");
                let second = if written { "vgl_FrontSecondaryColor;" } else { "vec4f(0.);" };
                add!(self, "o.extra=", second);
            }
            if through { self.language_through(one)?; } else { self.language_vertex(one)?; }
        } else if let Some(vp) = vp {
            add!(self, "o.color=");
            self.uniform(COLOR, 1)?;
            add!(self, ";");
            for i in 0..8 {
                add!(self, "o.t", i, "=vec4f(0.,0.,0.,1.);");
            }
            // Both are there to be written, whether or not both sides are drawn.
            add!(self, "var backResult=o.color;var backExtra=vec4f(0.);");
            if vp.writes(|to| *to == To::PointSize) {
                add!(self, "var pointResult=vec4f(1.);");
            }
            if writes_coord {
                add!(self, "var fogResult=vec4f(");
                self.uniform(fog::PARAM, 1)?;
                add!(self, ".w,0.,0.,1.);");
            }
            self.assembled(vp)?;
            if two { add!(self, "o.backColor=backResult;"); }
        } else {
            self.position()?;
            add!(self, "o.color=");
            self.attr(3)?;
            add!(self, ";");
            if lit {
                self.lit_vertex()?;
            }
            let mask = self.state[GENERATED];
            if mask != 0 {
                let need_normal = generation::normal(self.state);
                if need_normal || generation::key(self.state, 0) != 0 {
                    add!(self, "let genPos=");
                    self.matrix(MV)?;
                    add!(self, "*");
                    self.attr(0)?;
                    add!(self, ";");
                }
                if need_normal {
                    add!(self, "let genN=normalize(mat3x3f(");
                    for i in 0..3 {
                        if i > 0 {
                            add!(self, ",");
                        }
                        self.uniform(lighting::NORMAL + 4 * i, 1)?;
                        add!(self, ".xyz");
                    }
                    add!(self, ")*");
                    self.attr(2)?;
                    add!(
                        self,
                        ".xyz);let genDir=normalize(genPos.xyz/select(genPos.w,1.,genPos.w==0.));",
                        "let genR=reflect(genDir,genN);let genM=2.*length(genR+vec3f(0.,0.,1.));",
                        "let genUV=select(genR.xy/genM+vec2f(0.5),vec2f(0.5),genM==0.);"
                    );
                }
            }
            for i in 0..8 {
                if !fixed_f || self.state[UNITS + i * 32 + 2] != 0 {
                    let mask = (self.state[GENERATED] >> (4 * i)) & 15;
                    if mask != 0 {
                        add!(self, "var uv", i, "=");
                        self.attr(8 + i)?;
                        add!(self, ";");
                        for axis in 0..4 {
                            if mask & (1 << axis) != 0 {
                                add!(self, "uv", i, "[", axis, "]=");
                                let mode = self.state[UNITS + 32 * i + 24 + axis];
                                match mode {
                                    0x2400 | 0x2401 => {
                                        add!(self, "dot(");
                                        if mode == 0x2400 {
                                            add!(self, "genPos");
                                        } else {
                                            self.attr(0)?;
                                        }
                                        add!(self, ",");
                                        let base = if mode == 0x2400 {
                                            generation::EYE
                                        } else {
                                            PLANES
                                        };
                                        self.uniform(base + i * 16 + axis * 4, 1)?;
                                        add!(self, ");");
                                    }
                                    0x2402 => add!(self, "genUV[", axis, "];"),
                                    0x8511 => add!(self, "genN[", axis, "];"),
                                    0x8512 => add!(self, "genR[", axis, "];"),
                                    _ => return None,
                                }
                            }
                        }
                    }
                    add!(self, "o.t", i, "=");
                    self.matrix(TEX + 16 * i)?;
                    add!(self, "*");
                    if mask == 0 {
                        self.attr(8 + i)?;
                    } else {
                        add!(self, "uv", i);
                    }
                    add!(self, ";");
                }
            }
        }
        if planes != 0 {
            let written = clips.is_some_and(|one| one.vertex_writes("gl_ClipDistance"));
            if !written {
                add!(self, "let clipEye=");
                if clips.is_some() {
                    add!(self, "vgl_ClipVertex;");
                } else {
                    self.matrix(MV)?;
                    add!(self, "*");
                    self.attr(0)?;
                    add!(self, ";");
                }
            }
            add!(self, "o.clipLow=vec4f(1.);");
            if planes & 48 != 0 {
                add!(self, "o.clipHigh=vec2f(1.);");
            }
            for k in 0..6 {
                if planes & (1 << k) == 0 {
                    continue;
                }
                add!(
                    self,
                    if k < 4 { "o.clipLow[" } else { "o.clipHigh[" },
                    k % 4,
                    "]="
                );
                if written {
                    add!(self, "vgl_ClipDistance[", k, "];");
                    continue;
                }
                add!(self, "dot(clipEye,");
                self.uniform(generation::CLIP + k * 4, 1)?;
                add!(self, ");");
            }
        }
        if fog && !fixed_v && !writes_coord && !glsl_v {
            // A vertex program that exports no fog coordinate leaves full visibility.
            add!(self, "o.fog=1.;");
        } else if fog || raw {
            add!(self, "let pFog=");
            self.uniform(fog::PARAM, 1)?;
            if let Some(one) = program.filter(|_| glsl_v) {
                let written = one.vertex_writes("gl_FogFragCoord");
                add!(self, ";let cFog=", if written { "vgl_FogFragCoord;" } else { "0.;" });
            } else if writes_coord {
                add!(self, ";let cFog=fogResult.x;");
            } else if vp.is_some() {
                add!(self, ";let cFog=pFog.w;");
            } else if fog::coordinate(self.state) {
                if self.state[ATTR + 5 * 8 + 3] != 0 {
                    add!(self, ";let cFog=v.a5.x;");
                } else {
                    add!(self, ";let cFog=pFog.w;");
                }
            } else {
                add!(self, ";let eyeFog=");
                self.matrix(MV)?;
                add!(self, "*");
                self.attr(0)?;
                add!(
                    self,
                    ";let cFog=abs(eyeFog.z/select(eyeFog.w,1.,eyeFog.w==0.));"
                );
            }
            if raw {
                add!(self, "o.fog=cFog;");
            } else {
                add!(self, "o.fog=clamp(");
                self.fog_factor(self.state[fog::MODE])?;
                add!(self, ",0.,1.);");
            }
        }
        add!(self, "let clip=o.position;let ctl=");
        self.uniform(raster::REMAP, 1)?;
        add!(
            self,
            ";o.position=vec4f(clip.x,clip.y*ctl.x,clip.z*ctl.y+clip.w*ctl.z,clip.w);"
        );
        if points {
            // Clip the centre before expansion. Round in GL window coordinates
            // so offscreen targets and the window include the same boundary.
            add!(
                self,
                "if(clip.w<=0.||any(abs(clip.xy)>vec2f(clip.w))",
                "||o.position.z<0.||o.position.z>clip.w){",
                "o.position=vec4f(2.,2.,2.,1.);return o;}let p="
            );
            self.uniform(raster::POINT, 1)?;
            add!(self, ";let limits=");
            self.uniform(raster::DISTANCE, 1)?;
            let sized = program.is_some_and(|one| one.vertex_writes("gl_PointSize"));
            if sized && self.state[PIPE + 7] & 16 != 0 {
                add!(self, ";let size=vgl_PointSize;");
            } else if self.state[PIPE + 7] & 16 != 0 && writes(|to| *to == To::PointSize) {
                add!(self, ";let size=pointResult.x;");
            } else if self.state[PIPE + 7] & 32 != 0 {
                add!(self, ";let pe=");
                self.matrix(MV)?;
                add!(self, "*");
                self.attr(0)?;
                add!(
                    self,
                    ";let dist=length(pe.xyz)/select(abs(pe.w),1.,pe.w==0.);",
                    "let scale=dot(limits.xyz,vec3f(1.,dist,dist*dist));",
                    "let size=p.z*inverseSqrt(max(1.e-30,scale));"
                );
            } else {
                add!(self, ";let size=p.z;");
            }
            add!(
                self,
                "let side=clamp(floor(min(max(size,p.w),limits.w)+.5),1.,64.);",
                "let c=(clip.xy/clip.w+1.)*p.xy*.5;",
                "let lo=ceil(c-side*.5-.5);",
                "let d=array<vec2f,6>(vec2f(0.,0.),vec2f(1.,0.),vec2f(1.,1.),",
                "vec2f(0.,0.),vec2f(1.,1.),vec2f(0.,1.))[corner];",
                "let xy=((lo+d*side)*2./p.xy-1.)*clip.w;",
                "o.position=vec4f(xy.x,xy.y*ctl.x,o.position.zw);"
            );
        }
        add!(self, "return o;}\n");
        let facing = program.is_some_and(|one| one.faces());
        let counted = program.is_some_and(|one| one.counted(self.state).is_some());
        let sinks = fp.is_some_and(|one| one.writes(|to| *to == To::Depth));
        // WebGPU has no pipeline that writes a depth where there is none.
        let depth = framebuffer::has(self.state, 2)
            && (sinks || program.is_some_and(|one| one.fragment_reads("gl_FragDepth")));
        let outputs = self.fragment_header(back, [facing, counted], depth)?;
        if back {
            add!(
                self,
                "var v=inputLink;if(",
                if self.state[PIPE + 7] & polygon::BACK != 0 {
                    "true"
                } else {
                    "!front"
                },
                "){v.color=v.backColor;"
            );
            if shine {
                add!(self, "v.shine=v.backShine;");
            }
            add!(self, "}");
        }
        if planes != 0 {
            add!(self, "if(any(v.clipLow<vec4f(0.))){discard;}");
            if planes & 48 != 0 {
                add!(self, "if(any(v.clipHigh<vec2f(0.))){discard;}");
            }
        }
        if self.state[PIPE + 7] & polygon::STIPPLE != 0 {
            let base = self.count;
            for k in 0..16 {
                self.slot([(polygon::PATTERN + 4 * k) as u32, 1, 0, 0, 0])?;
            }
            // The target key includes its height and orientation.
            add!(self, "let sx=u32(v.position.x)&31u;let sy=(");
            if !framebuffer::offscreen(self.state) {
                add!(self, self.state[framebuffer::H] as usize, "u-1u-");
            }
            add!(
                self,
                "u32(v.position.y))&31u;let maskWord=",
                self.uniforms,
                base,
                "u+(sy>>1u)][(sy&1u)*2u+(sx>>4u)];if((u32(maskWord)&(1u<<(sx&15u)))==0u){discard;}"
            );
        }
        if let Some(one) = program.filter(|_| glsl_f) {
            self.language_fragment(one)?;
        } else if let Some(fp) = fp {
            if sinks { add!(self, "var depthResult=v.position;"); }
            self.assembled(fp)?;
            self.hold()?;
            if let Some(mode) = fp.fog {
                // ARB fog evaluates the interpolated coordinate per fragment, even
                // with GL_FOG disabled. Preserve the program's clamped alpha.
                add!(self, "let cFog=v.fog;let pFog=");
                self.uniform(fog::PARAM, 1)?;
                add!(self, ";let fogF=clamp(");
                self.fog_factor(mode)?;
                add!(self, ",0.,1.);col=vec4f(mix(");
                self.uniform(fog::COLOUR, 1)?;
                add!(self, ".rgb,col.rgb,fogF),col.a);");
            }
        } else {
            add!(self, "col=v.color;");
            for k in 0..8 {
                let t = UNITS + 32 * k;
                if self.state[t + 2] == 0 {
                    continue;
                }
                let cube = self.state[t + 2] & 2 != 0;
                add!(self, "let x", k, "=");
                if cube {
                    self.texture(k, k, true)?;
                    add!(self, "textureSample(t", k, ",s", k, ",v.t", k, ".xyz)");
                } else if self.shadow(k, k)? {
                    // A depth of fixed point is compared with what it can hold.
                    add!(self, "vec4f(textureSampleCompare(t", k, ",s", k, ",v.t", k, ".xy/v.t", k,
                        ".w,clamp(v.t", k, ".z/v.t", k, ".w,0.,1.)))");
                } else {
                    add!(self, "textureSample(t", k, ",s", k, ",v.t", k, ".xy/v.t", k, ".w)");
                }
                self.sampled(k)?;
                add!(self, ";");
            }
            for k in 0..8 {
                if self.state[UNITS + 32 * k + 2] != 0 {
                    self.environment(k)?;
                }
            }
        }
        if (shine || sum) && fixed_f {
            add!(
                self,
                "col=vec4f(col.rgb+",
                if shine { "v.shine" } else { "v.extra.rgb" },
                ",col.a);"
            );
            self.hold()?;
        }
        if fog {
            add!(self, "col=vec4f(mix(");
            self.uniform(fog::COLOUR, 1)?;
            add!(self, ".rgb,col.rgb,v.fog),col.a);");
        }
        if self.state[FLAGS] & ALPHA_TEST != 0 {
            match self.state[ALPHA] {
                0x200 => add!(self, "discard;"),
                0x207 => {}
                n @ 0x201..=0x206 => {
                    let cmp = ["<", "==", "<=", ">", "!=", ">="][n as usize - 0x201];
                    add!(self, "if(!(col.a", cmp);
                    self.uniform(REF, 1)?;
                    add!(self, ".x)){discard;}");
                }
                _ => return None,
            }
        }
        self.finish_fragment(outputs, program.filter(|_| glsl_f), depth)
    }

    fn fragment_header(&mut self, back: bool, [facing, counted]: [bool; 2], depth: bool) -> Option<usize> {
        let outputs = self.state[framebuffer::OUTPUTS] as usize;
        let second = second_source(self.state);
        let several = outputs > 1 || depth || second;
        if several {
            add!(self, "struct Colors{");
            for i in 0..outputs.max(1) {
                let ty = self.colour_type(i);
                add!(self, "@location(", i, ")", if second { "@blend_src(0) " } else { "" }, "c", i, ":", ty, ",");
            }
            if second { add!(self, "@location(0)@blend_src(1) c0s:vec4f,"); }
            add!(self, if depth { "@builtin(frag_depth) depth:f32}\n" } else { "}\n" });
        }
        add!(
            self,
            "@fragment fn fragmentMain(",
            if back {
                "inputLink:Link,@builtin(front_facing) front:bool"
            } else if facing {
                "v:Link,@builtin(front_facing) front:bool"
            } else {
                "v:Link"
            },
            if counted { ",@builtin(primitive_index) counted:u32" } else { "" },
            ")->",
            if several { "Colors" } else { "@location(0) " },
            if several { "" } else { self.colour_type(0) },
            "{var col=vec4f(0.,0.,0.,1.);\n"
        );
        Some(outputs)
    }

    fn colour_type(&self, k: usize) -> &'static str {
        ["vec4f", "vec4u", "vec4i"][framebuffer::numbers(self.state, k) as usize]
    }

    fn pixels(&mut self) -> Option<()> {
        let copy = self.state[PIPE + 7] & raster::COPY_PIXELS != 0;
        if copy {
            add!(self,
                "@group(1) @binding(0) var snapshot:texture_2d<f32>;",
                "@group(1) @binding(1) var<storage,read> lookup:array<u32>;"
            );
        }
        add!(self,
            "struct Link{@builtin(position) position:vec4f,",
            if copy { "" } else { "@location(0) color:vec4f," },
            "}@vertex fn vertexMain(@location(0) rect:vec4f,",
            if copy { "" } else { "@location(1) color:vec4f," },
            "@builtin(vertex_index) corner:u32)->Link{let xy=array<vec2f,6>(",
            "rect.xy,rect.zy,rect.zw,rect.xy,rect.zw,rect.xw)[corner];",
            "return Link(vec4f(xy,"
        );
        self.uniform(raster::POINT, 1)?;
        add!(self, if copy { ".x,1.));}" } else { ".x,1.),color);}" });
        let outputs = self.fragment_header(false, [false; 2], false)?;
        if copy {
            add!(self,
                "let p=vec2u(v.position.xy)-vec2u(lookup[0],lookup[1]);",
                "let src=vec2u(lookup[1027u+p.x],lookup[1027u+lookup[2]+p.y]);",
                "var c=vec4u(0u);if(all(src<textureDimensions(snapshot,0))){",
                "c=vec4u(round(textureLoad(snapshot,vec2i(src),0)*255.));}",
                "let alpha=lookup[771u+c.a];if(alpha>255u){discard;}",
                "col=vec4f(vec4u(lookup[3u+c.r],lookup[259u+c.g],lookup[515u+c.b],alpha))/255.;"
            );
        } else {
            add!(self, "col=v.color;");
        }
        if self.state[FLAGS] & fog::ON != 0 {
            add!(self, "let cFog=");
            self.uniform(raster::POINT, 1)?;
            add!(self, ".y;let pFog=");
            self.uniform(fog::PARAM, 1)?;
            add!(self, ";let amount=clamp(");
            if self.state[fog::MODE] == 0x2601 {
                add!(self, "select((pFog.z-cFog)/(pFog.z-pFog.y),1.,pFog.z==pFog.y)");
            } else {
                self.fog_factor(self.state[fog::MODE])?;
            }
            add!(self, ",0.,1.);col=vec4f(mix(");
            self.uniform(fog::COLOUR, 1)?;
            add!(self, ".rgb,col.rgb,amount),col.a);");
        }
        self.finish_fragment(outputs, None, false)
    }

    fn finish_fragment(
        &mut self, outputs: usize, program: Option<&Language>, depth: bool,
    ) -> Option<()> {
        add!(self, "return ");
        let second = second_source(self.state);
        let several = outputs > 1 || depth || second;
        if several {
            add!(self, "Colors(");
        }
        for k in 0..outputs.max(1) {
            if k != 0 {
                add!(self, ",");
            }
            let slot = (self.state[framebuffer::SLOTS] >> (2 * k)) & 3;
            let numbers = framebuffer::numbers(self.state, k);
            match program.filter(|_| slot != 0 || numbers != texels::FLOATS) {
                Some(one) => self.fragment_color(one.exe, slot as usize, 0, numbers)?,
                None => add!(self, "col"),
            }
        }
        if let Some(one) = program.filter(|_| second) {
            add!(self, ",");
            self.fragment_color(one.exe, 0, 1, texels::FLOATS)?;
        }
        if depth {
            add!(self, ",clamp(", if program.is_some() { "fgl_FragDepth" } else { "depthResult.z" }, ",0.,1.)");
        }
        if several {
            add!(self, ")");
        }
        add!(self, ";}\n");
        self.declare(program)
    }

    /// The uniforms and the textures, by what was read.
    fn declare(&mut self, program: Option<&Language>) -> Option<()> {
        let head = core::mem::take(&mut self.head);
        if head.is_empty() {
            add!(self, "@group(0) @binding(0) var<uniform> u:array<vec4f,", self.count, ">;\n");
        } else {
            add!(self, &*head, "a:array<vec4f,", self.count,
                ">}\n@group(0) @binding(0) var<uniform> u:Draw;\n");
        }
        for k in 0..TEXTURES {
            let word = self.slots[TEXTURES_AT + k];
            let compared = word >> 8 & texture::COMPARE_KEY != 0;
            if word != 0 {
                let own = self.names[k].zip(program);
                let (texture, sampler, name) = match own {
                    Some((name, _)) => ("glt", "gls", name),
                    None => ("t", "s", k),
                };
                let ty = match own {
                    Some((name, one)) => texture_type(&one.exe.linked.samplers[name].texture),
                    None => match (compared, target(word)) {
                        (true, _) => "texture_depth_2d",
                        (_, 1) => "texture_cube<f32>",
                        (_, 3) => "texture_3d<f32>",
                        _ => "texture_2d<f32>",
                    }.into(),
                };
                add!(
                    self,
                    "@group(0) @binding(",
                    1 + 2 * k,
                    ") var ",
                    texture,
                    name,
                    ":",
                    &*ty,
                    ";\n@group(0) @binding(",
                    2 + 2 * k,
                    ") var ",
                    sampler,
                    name,
                    if compared { ":sampler_comparison;\n" } else { ":sampler;\n" }
                );
                let key = word >> 8 & texture::KEY_BITS
                    & !(texture::DEPTH_KEY | texture::COMPARE_KEY);
                if key != 0 && own.is_none() {
                    let source = ["c.r", "c.g", "c.b", "c.a", "0.", "1."];
                    add!(self, "fn channels", k, "(c:vec4f)->vec4f{return vec4f(");
                    for i in 0..4 {
                        if i != 0 { add!(self, ","); }
                        add!(self, source[(((key - 1) >> (3*i)) & 7) as usize]);
                    }
                    add!(self, ");}\n");
                }
            }
        }
        self.slots[COUNT_AT] = self.count as u32;
        Some(())
    }
}

// Input in the scratch area is disposable and never aliases guest memory.
/// An ARB program's text without its comments.
unsafe fn clean(at: u32, len: u32) -> Option<String> {
    if len == 0 {
        return Some(String::new());
    }
    let mut text = core::slice::from_raw_parts(at as *const u8, len as usize).to_vec();
    let mut comment = false;
    for b in text.iter_mut() {
        match *b {
            b'#' => comment = true,
            b'\n' | b'\r' => comment = false,
            _ => {}
        }
        if comment || *b == 0 {
            *b = b' ';
        }
    }
    String::from_utf8(text).ok()
}

// What a pipeline's draws gather: a word of each texture bound, the vec4s of its uniforms and those
// of a program of GLSL before them; for the adapter, where the text is, and the text itself for
// `link_over`; and last, as a pipeline keeps no more than it has, five words of each vec4.
pub const TEXTURES_AT: usize = 0;
/// An ARB program's parameters are 256, and the other stage has its own.
pub const VECTORS: usize = 512;
/// The textures a pipeline binds: all a stage may read by GL_MAX_TEXTURE_IMAGE_UNITS.
pub const TEXTURES: usize = 16;
pub const COUNT_AT: usize = TEXTURES_AT + TEXTURES;
pub const LEAD_AT: usize = COUNT_AT + 1;
const TEXT_AT: usize = LEAD_AT + 1;
/// How many buffers and images the fragment stage writes, and a word of each (`glsl_kept.rs`).
const KEPT_AT: usize = TEXT_AT + 2;
pub const VECTORS_AT: usize = KEPT_AT + 1 + glsl::MOST;
const SLOT_WORDS: usize = VECTORS_AT + 5 * VECTORS;

/// The text of the state's pipeline, `slots` filled for its draws: its length, or an error below.
#[no_mangle]
pub unsafe extern "C" fn link(state: *const State, slots: *mut u32) -> i32 {
    let slots = core::slice::from_raw_parts_mut(slots, SLOT_WORDS);
    slots.fill(0);
    let mut w = Shader {
        state: &*state,
        slots,
        code: String::new(),
        count: 0,
        uniforms: "u[",
        head: String::new(),
        names: [None; TEXTURES],
        line: 2,
    };
    let [vs, vs_len, fs, fs_len] = [0, 1, 2, 3].map(|k| w.state[assembly::SOURCES + k]);
    let (Some(v), Some(f)) = (clean(vs, vs_len), clean(fs, fs_len)) else {
        return -3;
    };
    // Each was read as it was given (`assembly::upload`).
    let program = |text: &str, vertex| {
        if text.is_empty() { Ok(None) } else { assembly_text::read(text, vertex).map(Some) }
    };
    let (Ok(vp), Ok(fp)) = (program(&v, true), program(&f, false)) else { return -4 };
    if w.build(vp.as_ref(), fp.as_ref()).is_none() {
        return -(w.line as i32);
    }
    let Shader { slots, code, .. } = w;
    let size = code.len() as i32;
    // Pixels are drawn by a text of ours, whatever program is in use.
    if (*state)[PIPE + 7] & raster::PIXELS == 0 {
        let kind = (*state)[PIPE + 7];
        slots[LEAD_AT] = if kind & raster::FIXED == 0 { glsl::lead(&*state) } else { 0 };
        let all: &[glsl::Kept] =
            if kind & raster::COMPUTES != 0 && kind != raster::COMPUTES { &[] } else { glsl::kept(&*state) };
        let ours = glsl::words(kind);
        // Each has a place, or the draw is lost and said (`device.mjs` madeOf).
        if all.len() + ours.len() > glsl::MOST { return -5; }
        for (k, word) in all.iter().map(|one| one.word()).chain(ours.iter().copied()).enumerate() {
            slots[KEPT_AT] = k as u32 + 1;
            slots[KEPT_AT + 1 + k] = word;
        }
    }
    slots[TEXT_AT] = code.as_ptr() as u32;
    slots[TEXT_AT + 1] = Box::into_raw(Box::new(code)) as u32;
    size
}

/// Gives back the text `link` made.
#[no_mangle]
pub unsafe extern "C" fn link_over(text: *mut String) {
    drop(Box::from_raw(text));
}
