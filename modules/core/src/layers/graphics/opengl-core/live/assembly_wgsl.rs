/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// An ARB program's instructions (`assembly_text.rs`) as WGSL: registers are numbers, a source is
// bound by a name of its own, and what a parameter is bound to goes into the pipeline's gather
// list, an array the address register reaches one after another.

use super::assembly_text::{self, Bound as Parameter, From as Register, Instruction, Matrix, Program, Source, To};

/// Of a gather list's word: the four are computed from the state (`glsl_uniforms::derived`).
pub(super) const DERIVED: u32 = 1 << 28;
/// A component of those that is a number, 0 or 1, and no value's.
pub(super) const NOUGHT: u32 = 0xfffe;
pub(super) const UNIT: u32 = 0xffff;

/// What a parameter's vec4 is in a gather list.
fn gathered(one: &Parameter, fragment: bool) -> [u32; 5] {
    use glsl::state as of;
    let word = |at: usize, stride: u32| [at as u32, stride, 0, 0, 0];
    let file = |at: usize, k: u32| word(at + fragment as usize * 1024 + 4 * k as usize, 1);
    let whole = |variable: u32, k: u32| {
        [DERIVED | variable, 4 * k, 4 * k + 1, 4 * k + 2, 4 * k + 3]
    };
    // Scalars lie a vec4 each.
    let scalars = |variable: u32, all: [u32; 4]| {
        [DERIVED | variable, all[0], all[1], all[2], all[3]]
    };
    match *one {
        Parameter::Constant(all) => {
            let [x, y, z, w] = all.map(f32::to_bits);
            [0, x, y, z, w]
        }
        Parameter::Environment(k) => file(ENV, k),
        Parameter::Local(k) => file(LOCAL, k),
        Parameter::Row { matrix, unit, inverse, transpose, row } => {
            let plain = match matrix {
                Matrix::ModelView => MV,
                Matrix::Projection => PROJ,
                Matrix::Product => MVP,
                Matrix::Texture => 0,
            };
            if plain != 0 && !inverse {
                let row = row as usize;
                return if transpose { word(plain + 4 * row, 1) } else { word(plain + row, 4) };
            }
            let first = match matrix {
                Matrix::ModelView => of::MODEL_VIEW,
                Matrix::Projection => of::PROJECTION,
                Matrix::Product => of::PRODUCT,
                Matrix::Texture => of::TEXTURE,
            };
            // Kept by columns, so a row is the other's.
            whole(first + inverse as u32 * 2 + !transpose as u32, 4 * unit + row)
        }
        Parameter::Material { back, field } => {
            let k = [1, 2, 3, 0, 4][field];
            let of = of::MATERIAL + back as u32;
            if field == 4 { scalars(of, [4 * k, NOUGHT, NOUGHT, UNIT]) } else { whole(of, k) }
        }
        Parameter::Light { light, field } => {
            let at = 12 * light;
            match field {
                4 => scalars(of::LIGHTS, [9, 10, 11, 6].map(|k| 4 * (at + k))),
                5 => scalars(of::LIGHTS, [4 * (at + 5), 4 * (at + 5) + 1, 4 * (at + 5) + 2,
                    4 * (at + 8)]),
                6 => scalars(of::LIGHTS, [4 * (at + 4), 4 * (at + 4) + 1, 4 * (at + 4) + 2, UNIT]),
                _ => whole(of::LIGHTS, at + field as u32),
            }
        }
        Parameter::Ambient => whole(of::LIGHT_MODEL, 0),
        Parameter::Scene { back } => whole(of::SCENE + back as u32, 0),
        Parameter::Product { light, back, field } => {
            whole(of::PRODUCTS + back as u32, 3 * light + field as u32)
        }
        Parameter::Plane { unit, eye, coordinate } => {
            whole(of::PLANES + 4 * eye as u32 + coordinate, unit)
        }
        Parameter::Environs(unit) => word(unit_at(unit as usize) + 20, 1),
        Parameter::FogColour => word(fog::COLOUR, 1),
        Parameter::FogRange => scalars(of::FOG, [1, 2, 3, 4].map(|k| 4 * k)),
        Parameter::Clip(k) => word(generation::CLIP + 4 * k as usize, 1),
        Parameter::PointSize => scalars(of::POINT, [0, 1, 2, 3].map(|k| 4 * k)),
        Parameter::PointAttenuation => scalars(of::POINT, [16, 20, 24, UNIT]),
        Parameter::DepthRange => scalars(of::DEPTH_RANGE, [0, 4, 8, UNIT]),
    }
}

impl Shader<'_> {
    fn assembled(&mut self, program: &Program) -> Option<()> {
        for k in 0..program.temporaries {
            add!(self, "var r", k, ":vec4f;");
        }
        if program.body.iter().any(|one| one.to == To::Address) {
            add!(self, "var reached=0i;\n");
        }
        if program.invariant {
            self.position()?;
        }
        // One after another, whatever else has the same: the address register counts on it.
        let mut arrays = Vec::new();
        for all in &program.arrays {
            let first = self.count;
            for one in all {
                self.slot_anew(gathered(one, !program.vertex))?;
            }
            arrays.push((first, all.len()));
        }
        for (k, one) in program.body.iter().enumerate() {
            self.line = 1000 + !program.vertex as u32 * 10000 + k as u32;
            self.instruction(one, &arrays, !program.vertex)?;
        }
        Some(())
    }

    fn slot_anew(&mut self, data: [u32; 5]) -> Option<usize> {
        let k = self.count;
        self.slots.get_mut(..TEXTURES_AT)?.get_mut(5 * k..5 * k + 5)?.copy_from_slice(&data);
        self.count += 1;
        Some(k)
    }

    fn read(&mut self, from: &Register, arrays: &[(usize, usize)], fragment: bool) -> Option<()> {
        match *from {
            Register::Temporary(k) => add!(self, "r", k),
            // Both are one (the extension's table X.1): what was set by the number, else by the name.
            Register::Vertex { k, named: false } if matches!(k, 2..=5 | 8..=15) => {
                let at = 4 * k as u32;
                let of = DERIVED | glsl::state::ATTRIBUTES;
                let own = self.slot([of, at, at + 1, at + 2, at + 3])?;
                let given = self.slot([of, 64 + k as u32, NOUGHT, NOUGHT, NOUGHT])?;
                add!(self, "select(");
                self.attr(k)?;
                add!(self, ",", self.uniforms, own, "],", self.uniforms, given, "].x!=0.)");
            }
            Register::Vertex { k, .. } => self.attr(k)?,
            Register::Position if framebuffer::offscreen(self.state) => add!(self, "v.position"),
            Register::Position => {
                add!(self, "vec4f(v.position.x,");
                self.height()?;
                add!(self, "-v.position.y,v.position.zw)")
            }
            Register::Colour { second: false } => add!(self, "v.color"),
            Register::Colour { .. } => {
                let shines = lighting::active(self.state) && lighting::separate(self.state)
                    && self.state[PROGRAM_V] == 0;
                add!(self, if shines { "vec4f(v.shine,1.)" } else { "v.extra" });
            }
            Register::Fog => add!(self, "vec4f(v.fog,0.,0.,1.)"),
            Register::Coordinate(k) => add!(self, "v.t", k),
            Register::Parameter(ref one) => {
                let k = self.slot(gathered(one, fragment))?;
                add!(self, self.uniforms, k, "]");
            }
            Register::Relative { array, offset } => {
                let (first, n) = arrays[array];
                // Past the array's ends it is the last there is.
                add!(self, self.uniforms, first, "u+u32(clamp(reached",
                    if offset < 0 { "-" } else { "+" }, offset.unsigned_abs() as usize, ",0,",
                    n - 1, "))]");
            }
        }
        Some(())
    }

    fn operand(
        &mut self, name: &str, one: &Source, arrays: &[(usize, usize)], fragment: bool,
    ) -> Option<()> {
        const LANES: [&str; 4] = ["x", "y", "z", "w"];
        let alike = one.minus.iter().all(|&minus| minus == one.minus[0])
            && one.pick.iter().all(|&k| k < assembly_text::ZERO);
        add!(self, "let ", name, if alike { "" } else { "0" }, "=",
            if alike && one.minus[0] { "-(" } else { "(" });
        self.read(&one.from, arrays, fragment)?;
        add!(self, ")");
        if alike {
            if one.pick != [0, 1, 2, 3] {
                add!(self, ".");
                one.pick.iter().try_for_each(|&k| LANES[k as usize].put(self))?;
            }
            add!(self, ";");
            return Some(());
        }
        // A component by itself, with a sign of its own or a number in its place.
        add!(self, ";let ", name, "=vec4f(");
        for (k, (&pick, &minus)) in one.pick.iter().zip(&one.minus).enumerate() {
            if k != 0 { add!(self, ","); }
            if minus { add!(self, "-"); }
            match pick {
                assembly_text::ZERO => add!(self, "0."),
                assembly_text::ONE => add!(self, "1."),
                _ => add!(self, name, "0.", LANES[pick as usize]),
            }
        }
        add!(self, ");");
        Some(())
    }

    fn instruction(
        &mut self, one: &Instruction, arrays: &[(usize, usize)], fragment: bool,
    ) -> Option<()> {
        add!(self, "{");
        for (name, source) in ["a", "b", "c"].iter().zip(&one.sources) {
            self.operand(name, source, arrays, fragment)?;
        }
        if one.op == "KIL" {
            add!(self, "if(any(a<vec4f(0.))){discard;}}\n");
            return Some(());
        }
        if let To::Address = one.to {
            add!(self, "reached=i32(floor(a.x));}\n");
            return Some(());
        }
        match one.op {
            "EXP" => add!(self, "let e=floor(a.x);"),
            "LOG" => add!(self, "let e=floor(log2(abs(a.x)));"),
            _ => {}
        }
        add!(self, "let val=");
        if one.saturate { add!(self, "clamp("); }
        match one.op {
            "TEX" | "TXB" | "TXP" => self.sample(one)?,
            op => add!(self, match op {
                "ABS" => "abs(a)",
                "ADD" => "a+b",
                "CMP" => "select(c,b,a<vec4f(0.))",
                "COS" => "vec4f(cos(a.x))",
                "DP3" => "vec4f(dot(a.xyz,b.xyz))",
                "DP4" => "vec4f(dot(a,b))",
                "DPH" => "vec4f(dot(a.xyz,b.xyz)+b.w)",
                "DST" => "vec4f(1.,a.y*b.y,a.z,b.w)",
                "EX2" => "vec4f(exp2(a.x))",
                "EXP" => "vec4f(exp2(e),a.x-e,exp2(a.x),1.)",
                "FLR" => "floor(a)",
                "FRC" => "fract(a)",
                "LG2" => "vec4f(log2(a.x))",
                // A power of nought is 1 for an exponent of nought, which WGSL leaves open.
                "LIT" => "vec4f(1.,max(a.x,0.),select(0.,select(pow(max(a.y,0.),\
                    clamp(a.w,-128.,128.)),1.,a.w==0.),a.x>0.),1.)",
                "LOG" => "vec4f(e,abs(a.x)/exp2(e),log2(abs(a.x)),1.)",
                "LRP" => "a*b+(vec4f(1.)-a)*c",
                "MAD" => "a*b+c",
                "MAX" => "max(a,b)",
                "MIN" => "min(a,b)",
                "MOV" | "SWZ" => "a",
                "MUL" => "a*b",
                "POW" => "vec4f(pow(a.x,b.x))",
                "RCP" => "vec4f(1./a.x)",
                // Of its magnitude, as the specification has it.
                "RSQ" => "vec4f(1./sqrt(abs(a.x)))",
                "SCS" => "vec4f(cos(a.x),sin(a.x),0.,1.)",
                "SGE" => "select(vec4f(0.),vec4f(1.),a>=b)",
                "SIN" => "vec4f(sin(a.x))",
                "SLT" => "select(vec4f(0.),vec4f(1.),a<b)",
                "SUB" => "a-b",
                "XPD" => "vec4f(cross(a.xyz,b.xyz),1.)",
                _ => return None,
            }),
        }
        if one.saturate { add!(self, ",vec4f(0.),vec4f(1.))"); }
        add!(self, ";");
        let name = match one.to {
            To::Temporary(k) => format!("r{k}"),
            To::Coordinate(k) => format!("o.t{k}"),
            To::Position => "o.position".into(),
            To::Colour { .. } if fragment => "col".into(),
            To::Colour { back: false, second: false } => "o.color".into(),
            To::Colour { back: false, second: true } => "o.extra".into(),
            To::Colour { back: true, second: false } => "backResult".into(),
            To::Colour { back: true, second: true } => "backExtra".into(),
            To::Fog => "fogResult".into(),
            To::PointSize => "pointResult".into(),
            // The depth is the result's third.
            To::Depth => "depthResult".into(),
            To::Nothing | To::Address => return None,
        };
        // Each component by itself: WGSL writes no swizzle.
        if one.mask == 15 {
            add!(self, &*name, "=val;");
        } else {
            for (k, &lane) in ["x", "y", "z", "w"].iter().enumerate() {
                if one.mask >> k & 1 != 0 { add!(self, &*name, ".", lane, "=val.", lane, ";"); }
            }
        }
        add!(self, "}\n");
        Some(())
    }

    fn sample(&mut self, one: &Instruction) -> Option<()> {
        let sampled = one.sampled?;
        let unit = sampled.unit;
        let (slot, of) = match sampled.target {
            "CUBE" => (1, "xyz"),
            "1D" => (2, "x"),
            "3D" => (3, "xyz"),
            "RECT" => (texture::RECTANGLE_SLOT, "xy"),
            _ => (0, "xy"),
        };
        self.unit(unit, unit, slot, 0)?;
        add!(self, if one.op == "TXB" { "textureSampleBias(t" } else { "textureSample(t" }, unit,
            ",s", unit, ",");
        // One of nought samples where it starts, as devices do.
        let at = match (one.op, of) {
            ("TXP", "x") => "vec2f(select(0.,a.x/a.w,a.w!=0.),.5)",
            (_, "x") => "vec2f(a.x,.5)",
            ("TXP", "xy") => "select(vec2f(0.),a.xy/a.w,a.w!=0.)",
            (_, "xy") => "a.xy",
            ("TXP", _) => "a.xyz/a.w",
            _ => "a.xyz",
        };
        add!(self, at);
        // A rectangle's coordinates count its texels.
        if slot == texture::RECTANGLE_SLOT {
            add!(self, "/vec2f(textureDimensions(t", unit, "))");
        }
        if one.op == "TXB" { add!(self, ",a.w"); }
        add!(self, ")");
        self.sampled(unit)
    }
}
