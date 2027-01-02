/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The text of an ARB vertex or fragment program (ARB_vertex_program and ARB_fragment_program,
//! their section 2.14.2 and 3.11.2 grammars), read into its instructions: names resolved, each
//! parameter to what it is bound to. What is wrong is said with the byte it is at, as
//! GL_PROGRAM_ERROR_POSITION_ARB answers.

use alloc::{format, string::String, vec, vec::Vec};

/// Where it is wrong, and what.
pub type Wrong = (usize, String);
type Read<T> = Result<T, Wrong>;

const INSTRUCTIONS: usize = 512;
const TEMPORARIES: usize = 32;
const PARAMETERS: usize = 256;
const LOCALS: u32 = 256;
const ENVIRONMENT: u32 = 96;

/// A matrix of the state, and how it is taken.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Matrix {
    ModelView,
    Projection,
    Product,
    Texture,
}

/// What a parameter is bound to.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Bound {
    Constant([f32; 4]),
    Environment(u32),
    Local(u32),
    /// A row of a matrix of a texture's unit; `inverse`, and `transpose`.
    Row { matrix: Matrix, unit: u32, inverse: bool, transpose: bool, row: u32 },
    /// Of a light, a material: a field, as `state.` names it (`FIELDS`), and the side.
    Light { light: u32, field: usize },
    Material { back: bool, field: usize },
    Ambient,
    Scene { back: bool },
    Product { light: u32, back: bool, field: usize },
    Plane { unit: u32, eye: bool, coordinate: u32 },
    Environs(u32),
    FogColour,
    FogRange,
    Clip(u32),
    PointSize,
    PointAttenuation,
    DepthRange,
}

/// The fields of a light and of a material, the first three those of their product.
const LIGHT: [&str; 7] =
    ["ambient", "diffuse", "specular", "position", "attenuation", "spot", "half"];
const MATERIAL: [&str; 5] = ["ambient", "diffuse", "specular", "emission", "shininess"];

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum From {
    Temporary(usize),
    /// A vertex's attribute by its number, `named` where the program calls it by its name.
    Vertex { k: usize, named: bool },
    Position,
    Colour { second: bool },
    Fog,
    Coordinate(usize),
    Parameter(Bound),
    /// An array by its number, at an offset from the address register.
    Relative { array: usize, offset: i32 },
}

/// A component's `pick`: 0 to 3 of the register, or the numbers 0 and 1.
pub const ZERO: u8 = 4;
pub const ONE: u8 = 5;

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Source {
    pub from: From,
    pub pick: [u8; 4],
    pub minus: [bool; 4],
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum To {
    Nothing,
    Temporary(usize),
    Address,
    Position,
    Colour { back: bool, second: bool },
    Fog,
    PointSize,
    Coordinate(usize),
    Depth,
}

/// What a texture instruction samples, by the number the context has of the target.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Sampled {
    pub unit: usize,
    pub target: &'static str,
}

#[derive(Clone, Debug)]
pub struct Instruction {
    pub op: &'static str,
    pub saturate: bool,
    pub to: To,
    /// A bit a component, x the lowest.
    pub mask: u8,
    pub sources: Vec<Source>,
    pub sampled: Option<Sampled>,
}

#[derive(Clone, Debug, Default)]
pub struct Program {
    pub vertex: bool,
    pub invariant: bool,
    /// The mode of a fog option.
    pub fog: Option<u32>,
    pub temporaries: usize,
    /// What the address register reaches, each an array of its own.
    pub arrays: Vec<Vec<Bound>>,
    pub body: Vec<Instruction>,
}

impl Program {
    pub fn reads(&self, what: impl Fn(&From) -> bool) -> bool {
        self.body.iter().flat_map(|one| &one.sources).any(|one| what(&one.from))
    }

    pub fn writes(&self, what: impl Fn(&To) -> bool) -> bool {
        self.body.iter().any(|one| what(&one.to))
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Header,
    Name,
    Whole,
    Number,
    Sign,
}

#[derive(Clone, Copy)]
struct Token<'a> {
    kind: Kind,
    text: &'a str,
    at: usize,
}

fn tokens(text: &str) -> Read<Vec<Token<'_>>> {
    let bytes = text.as_bytes();
    let letter = |at: usize| bytes.get(at).is_some_and(|&b| {
        b.is_ascii_alphabetic() || b == b'_' || b == b'$'
    });
    let digit = |at: usize| bytes.get(at).is_some_and(u8::is_ascii_digit);
    let part = |at: usize| letter(at) || digit(at);
    let run = |mut at: usize, of: &dyn Fn(usize) -> bool| {
        while of(at) {
            at += 1;
        }
        at
    };
    let mut all = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let start = at;
        let b = bytes[at];
        let kind = if b.is_ascii_whitespace() || b == 11 || b == 0 {
            at += 1;
            continue;
        } else if b == b'#' {
            at = run(at, &|k| bytes.get(k).is_some_and(|&b| b != b'\n' && b != b'\r'));
            continue;
        } else if bytes[at..].starts_with(b"!!") {
            at = run(at + 2, &|k| part(k) || bytes.get(k) == Some(&b'.'));
            Kind::Header
        } else if digit(at) || (b == b'.' && digit(at + 1)) {
            at = run(at, &digit);
            let mut kind = Kind::Whole;
            // A point with no digit after it is the range's, but for one that ends the number.
            if bytes.get(at) == Some(&b'.') && bytes.get(at + 1) != Some(&b'.') && !letter(at + 1) {
                kind = Kind::Number;
                at = run(at + 1, &digit);
            }
            if matches!(bytes.get(at), Some(b'e' | b'E')) {
                let sign = matches!(bytes.get(at + 1), Some(b'+' | b'-')) as usize;
                if digit(at + 1 + sign) {
                    kind = Kind::Number;
                    at = run(at + 1 + sign, &digit);
                }
            }
            // A target's name begins with a digit: 1D, 2D.
            if letter(at) {
                at = run(at, &part);
                kind = Kind::Name;
            }
            kind
        } else if letter(at) {
            at = run(at, &part);
            Kind::Name
        } else if bytes[at..].starts_with(b"..") {
            at += 2;
            Kind::Sign
        } else if b";,={}[]()+-.".contains(&b) {
            at += 1;
            Kind::Sign
        } else {
            return Err((at, "a character no program has".into()));
        };
        all.push(Token { kind, text: &text[start..at], at: start });
    }
    Ok(all)
}

/// How an instruction takes its sources: how many, and whether each is a scalar.
fn shape(op: &str, vertex: bool) -> Option<(&'static str, usize, bool)> {
    const BOTH: [(&str, usize, bool); 21] = [
        ("ABS", 1, false), ("FLR", 1, false), ("FRC", 1, false), ("LIT", 1, false),
        ("MOV", 1, false), ("EX2", 1, true), ("LG2", 1, true), ("RCP", 1, true),
        ("RSQ", 1, true), ("POW", 2, true), ("ADD", 2, false), ("DP3", 2, false),
        ("DP4", 2, false), ("DPH", 2, false), ("DST", 2, false), ("MAX", 2, false),
        ("MIN", 2, false), ("MUL", 2, false), ("SUB", 2, false), ("XPD", 2, false),
        ("MAD", 3, false),
    ];
    const MORE: [(&str, usize, bool); 3] = [("SGE", 2, false), ("SLT", 2, false), ("SWZ", 1, false)];
    const VERTEX: [(&str, usize, bool); 3] = [("ARL", 1, true), ("EXP", 1, true), ("LOG", 1, true)];
    const FRAGMENT: [(&str, usize, bool); 9] = [
        ("COS", 1, true), ("SIN", 1, true), ("SCS", 1, true), ("CMP", 3, false),
        ("LRP", 3, false), ("TEX", 1, false), ("TXB", 1, false), ("TXP", 1, false),
        ("KIL", 1, false),
    ];
    let own: &[_] = if vertex { &VERTEX } else { &FRAGMENT };
    BOTH.iter().chain(&MORE).chain(own).find(|one| one.0 == op).copied()
}

#[derive(Clone)]
enum Name {
    Temporary(usize),
    Address,
    Parameter(Vec<Bound>),
    Array(Vec<Bound>, Option<usize>),
    Attribute(From),
    Output(To),
}

const RESERVED: [&str; 8] =
    ["END", "fragment", "program", "result", "state", "texture", "vertex", "OPTION"];

struct Reader<'a> {
    all: Vec<Token<'a>>,
    at: usize,
    end: usize,
    names: Vec<(&'a str, Name)>,
    program: Program,
    /// The attributes named each way, which one program may not mix for the same one.
    named: u32,
    numbered: u32,
    parameters: usize,
}

/// The program of a text, of a vertex or of a fragment.
pub fn read(text: &str, vertex: bool) -> Read<Program> {
    let all = tokens(text)?;
    let mut reader = Reader {
        all, at: 0, end: text.len(), names: Vec::new(),
        program: Program { vertex, ..Program::default() }, named: 0, numbered: 0, parameters: 0,
    };
    reader.whole()?;
    Ok(reader.program)
}

impl<'a> Reader<'a> {
    fn here(&self) -> usize {
        self.all.get(self.at).map_or(self.end, |one| one.at)
    }

    fn wrong<T>(&self, what: &str) -> Read<T> {
        Err((self.here(), what.into()))
    }

    fn next(&mut self) -> Read<Token<'a>> {
        let Some(&one) = self.all.get(self.at) else { return self.wrong("the text ends here") };
        self.at += 1;
        Ok(one)
    }

    fn is(&self, text: &str) -> bool {
        self.all.get(self.at).is_some_and(|one| one.text == text)
    }

    fn takes(&mut self, text: &str) -> bool {
        let is = self.is(text);
        self.at += is as usize;
        is
    }

    fn asks(&mut self, text: &str) -> Read<()> {
        if self.takes(text) { Ok(()) } else { self.wrong(&format!("'{text}' is to be here")) }
    }

    /// A point and one of these names, of which a swizzle is none.
    fn takes_field(&mut self, names: &[&'static str]) -> Option<&'static str> {
        if !self.is(".") {
            return None;
        }
        let next = self.all.get(self.at + 1)?;
        let found = names.iter().find(|&&one| one == next.text)?;
        self.at += 2;
        Some(found)
    }

    fn field(&mut self) -> Read<&'a str> {
        self.asks(".")?;
        self.name()
    }

    fn name(&mut self) -> Read<&'a str> {
        let one = self.next()?;
        if one.kind == Kind::Name { Ok(one.text) } else { Err((one.at, "a name is to be here".into())) }
    }

    fn fresh(&mut self) -> Read<&'a str> {
        let at = self.here();
        let name = self.name()?;
        let op = name.strip_suffix("_SAT").unwrap_or(name);
        if RESERVED.contains(&name) || shape(op, true).is_some() || shape(op, false).is_some() {
            return Err((at, format!("{name} is a word of the language")));
        }
        if self.names.iter().any(|one| one.0 == name) {
            return Err((at, format!("{name} is declared twice")));
        }
        Ok(name)
    }

    fn whole_number(&mut self, below: u32) -> Read<u32> {
        let one = self.next()?;
        match one.text.parse::<u32>() {
            Ok(n) if one.kind == Kind::Whole && n < below => Ok(n),
            _ => Err((one.at, format!("a whole number below {below} is to be here"))),
        }
    }

    fn bracketed(&mut self, below: u32) -> Read<u32> {
        self.asks("[")?;
        let n = self.whole_number(below)?;
        self.asks("]")?;
        Ok(n)
    }

    /// The same where a name without one means the first.
    fn perhaps(&mut self, below: u32) -> Read<u32> {
        if self.is("[") { self.bracketed(below) } else { Ok(0) }
    }

    fn whole(&mut self) -> Read<()> {
        let header = if self.program.vertex { "!!ARBvp1.0" } else { "!!ARBfp1.0" };
        if !self.takes(header) {
            return Err((0, format!("{header} is to begin it")));
        }
        while self.takes("OPTION") {
            self.option()?;
            self.asks(";")?;
        }
        loop {
            let at = self.here();
            if self.takes("END") {
                break;
            }
            match self.all.get(self.at).map(|one| one.text) {
                Some("TEMP") => {
                    self.at += 1;
                    loop {
                        let name = self.fresh()?;
                        let n = self.program.temporaries;
                        if n == TEMPORARIES {
                            return Err((at, format!("more than {TEMPORARIES} temporaries")));
                        }
                        self.names.push((name, Name::Temporary(n)));
                        self.program.temporaries += 1;
                        if !self.takes(",") { break; }
                    }
                }
                Some("ADDRESS") if self.program.vertex => {
                    self.at += 1;
                    let name = self.fresh()?;
                    if self.names.iter().any(|one| matches!(one.1, Name::Address)) {
                        return Err((at, "more than one address register".into()));
                    }
                    self.names.push((name, Name::Address));
                }
                Some("ALIAS") => {
                    self.at += 1;
                    let name = self.fresh()?;
                    self.asks("=")?;
                    let of = self.known()?;
                    let what = self.names[of].1.clone();
                    self.names.push((name, what));
                }
                Some("ATTRIB") => {
                    self.at += 1;
                    let name = self.fresh()?;
                    self.asks("=")?;
                    let of = self.attribute()?;
                    self.names.push((name, Name::Attribute(of)));
                }
                Some("OUTPUT") => {
                    self.at += 1;
                    let name = self.fresh()?;
                    self.asks("=")?;
                    self.asks("result")?;
                    let to = self.result()?;
                    self.names.push((name, Name::Output(to)));
                }
                Some("PARAM") => {
                    self.at += 1;
                    self.parameter()?;
                }
                _ => self.instruction()?,
            }
            self.asks(";")?;
        }
        if self.at < self.all.len() {
            return self.wrong("nothing follows END");
        }
        if self.named & self.numbered != 0 {
            return Err((self.end, "an attribute is read by its name and by its number".into()));
        }
        Ok(())
    }

    fn option(&mut self) -> Read<()> {
        let at = self.here();
        let name = self.name()?;
        let fog = match name {
            "ARB_position_invariant" if self.program.vertex => {
                self.program.invariant = true;
                return Ok(());
            }
            _ if self.program.vertex => None,
            "ARB_precision_hint_fastest" | "ARB_precision_hint_nicest" => return Ok(()),
            "ARB_fog_linear" => Some(0x2601),
            "ARB_fog_exp" => Some(0x800),
            "ARB_fog_exp2" => Some(0x801),
            _ => None,
        };
        if fog.is_none() || self.program.fog.is_some() {
            return Err((at, format!("the option {name} is not one to take here")));
        }
        self.program.fog = fog;
        Ok(())
    }

    /// The number among the names of one declared before.
    fn known(&mut self) -> Read<usize> {
        let at = self.here();
        let name = self.name()?;
        self.names.iter().position(|one| one.0 == name)
            .ok_or_else(|| (at, format!("{name} is not declared")))
    }

    fn attribute(&mut self) -> Read<From> {
        if !self.program.vertex {
            self.asks("fragment")?;
            let at = self.here();
            return Ok(match self.field()? {
                "position" => From::Position,
                "fogcoord" => From::Fog,
                "color" => From::Colour { second: self.second() },
                "texcoord" => From::Coordinate(self.perhaps(8)? as usize),
                name => return Err((at, format!("fragment.{name} is no attribute"))),
            });
        }
        self.asks("vertex")?;
        let at = self.here();
        let n = match self.field()? {
            "position" => 0,
            // Blending of vertices by weights is not there, and one of them is the attribute 1.
            "weight" => match self.perhaps(4)? {
                0 => 1,
                _ => return Err((at, "one weight is all there is".into())),
            },
            "normal" => 2,
            "color" => 3 + self.second() as u32,
            "fogcoord" => 5,
            "texcoord" => 8 + self.perhaps(8)?,
            "attrib" => {
                let n = self.bracketed(16)?;
                self.numbered |= 1 << n;
                return Ok(From::Vertex { k: n as usize, named: false });
            }
            name => return Err((at, format!("vertex.{name} is no attribute"))),
        };
        self.named |= 1 << n;
        Ok(From::Vertex { k: n as usize, named: true })
    }

    /// The colour a name goes on with.
    fn second(&mut self) -> bool {
        self.takes_field(&["primary", "secondary"]) == Some("secondary")
    }

    fn back(&mut self) -> bool {
        self.takes_field(&["front", "back"]) == Some("back")
    }

    fn result(&mut self) -> Read<To> {
        let at = self.here();
        Ok(match (self.field()?, self.program.vertex) {
            ("position", true) if self.program.invariant => {
                return Err((at, "the position is the fixed one's".into()));
            }
            ("position", true) => To::Position,
            ("fogcoord", true) => To::Fog,
            ("pointsize", true) => To::PointSize,
            ("color", true) => To::Colour { back: self.back(), second: self.second() },
            ("texcoord", true) => To::Coordinate(self.perhaps(8)? as usize),
            ("color", false) => To::Colour { back: false, second: false },
            ("depth", false) => To::Depth,
            (name, _) => return Err((at, format!("result.{name} is none of its results"))),
        })
    }

    fn signed(&mut self) -> Read<f32> {
        let minus = self.takes("-");
        if !minus { self.takes("+"); }
        let one = self.next()?;
        match one.text.parse::<f32>() {
            Ok(n) if matches!(one.kind, Kind::Whole | Kind::Number) => Ok(if minus { -n } else { n }),
            _ => Err((one.at, "a number is to be here".into())),
        }
    }

    fn constant(&mut self) -> Read<Bound> {
        self.asks("{")?;
        // What is not given is 0, and the last 1.
        let mut all = [0., 0., 0., 1.];
        let mut n = 0;
        loop {
            if n == 4 { return self.wrong("a constant has four numbers at most"); }
            all[n] = self.signed()?;
            n += 1;
            if !self.takes(",") { break; }
        }
        self.asks("}")?;
        Ok(Bound::Constant(all))
    }

    /// A range of a program's parameters or a matrix's rows, of one where there may be no more.
    fn range(&mut self, below: u32, many: bool) -> Read<(u32, u32)> {
        self.asks("[")?;
        let first = self.whole_number(below)?;
        let at = self.here();
        let last = if self.takes("..") { self.whole_number(below)? } else { first };
        if last < first || (last != first && !many) {
            return Err((at, "no such range here".into()));
        }
        self.asks("]")?;
        Ok((first, last))
    }

    /// What is bound by one item; `many` in an array's list, which takes ranges.
    fn bound(&mut self, many: bool) -> Read<Vec<Bound>> {
        if self.is("{") {
            return Ok(vec![self.constant()?]);
        }
        let at = self.here();
        if self.takes("program") {
            let name = self.field()?;
            let (below, of): (u32, fn(u32) -> Bound) = match name {
                "env" => (ENVIRONMENT, Bound::Environment),
                "local" => (LOCALS, Bound::Local),
                _ => return Err((at, format!("program.{name} is no parameter"))),
            };
            let (first, last) = self.range(below, many)?;
            return Ok((first..=last).map(of).collect());
        }
        if self.takes("state") {
            return self.state(many);
        }
        // A number by itself is all four of a constant.
        let n = self.signed()?;
        Ok(vec![Bound::Constant([n; 4])])
    }

    fn one_of(&mut self, names: &[&str]) -> Read<usize> {
        let at = self.here();
        let name = self.field()?;
        names.iter().position(|&one| one == name)
            .ok_or_else(|| (at, format!("the state has no {name} there")))
    }

    fn state(&mut self, many: bool) -> Read<Vec<Bound>> {
        let at = self.here();
        let one = match self.field()? {
            "matrix" => return self.matrix(many),
            "material" => {
                let back = self.back();
                Bound::Material { back, field: self.one_of(&MATERIAL)? }
            }
            "light" => {
                let light = self.bracketed(8)?;
                let field = self.one_of(&LIGHT)?;
                if LIGHT[field] == "spot" { self.one_of(&["direction"])?; }
                Bound::Light { light, field }
            }
            "lightmodel" => match self.takes_field(&["ambient"]) {
                Some(_) => Bound::Ambient,
                None => {
                    let back = self.back();
                    self.one_of(&["scenecolor"])?;
                    Bound::Scene { back }
                }
            },
            "lightprod" => {
                let light = self.bracketed(8)?;
                let back = self.back();
                Bound::Product { light, back, field: self.one_of(&LIGHT[..3])? }
            }
            "texgen" => {
                let unit = self.perhaps(8)?;
                let eye = self.one_of(&["object", "eye"])? == 1;
                Bound::Plane { unit, eye, coordinate: self.one_of(&["s", "t", "r", "q"])? as u32 }
            }
            "texenv" => {
                let unit = self.perhaps(8)?;
                self.one_of(&["color"])?;
                Bound::Environs(unit)
            }
            "fog" => [Bound::FogColour, Bound::FogRange][self.one_of(&["color", "params"])?],
            "clip" => {
                let n = self.bracketed(6)?;
                self.one_of(&["plane"])?;
                Bound::Clip(n)
            }
            "point" => {
                [Bound::PointSize, Bound::PointAttenuation][self.one_of(&["size", "attenuation"])?]
            }
            "depth" => {
                self.one_of(&["range"])?;
                Bound::DepthRange
            }
            name => return Err((at, format!("state.{name} is no state to read"))),
        };
        Ok(vec![one])
    }

    fn matrix(&mut self, many: bool) -> Read<Vec<Bound>> {
        let at = self.here();
        let (matrix, unit) = match self.field()? {
            "modelview" => (Matrix::ModelView, self.perhaps(1)?),
            "projection" => (Matrix::Projection, 0),
            "mvp" => (Matrix::Product, 0),
            "texture" => (Matrix::Texture, self.perhaps(8)?),
            name => return Err((at, format!("state.matrix.{name} is not kept"))),
        };
        let taken = self.takes_field(&["inverse", "transpose", "invtrans"]);
        let inverse = matches!(taken, Some("inverse" | "invtrans"));
        let transpose = matches!(taken, Some("transpose" | "invtrans"));
        let (first, last) = if self.takes_field(&["row"]).is_some() {
            self.range(4, many)?
        } else if many {
            (0, 3)
        } else {
            return Err((at, "a whole matrix goes into an array".into()));
        };
        Ok((first..=last)
            .map(|row| Bound::Row { matrix, unit, inverse, transpose, row }).collect())
    }

    fn parameter(&mut self) -> Read<()> {
        let at = self.here();
        let name = self.fresh()?;
        let mut size = None;
        let array = self.takes("[");
        if array {
            if !self.is("]") { size = Some(self.whole_number(PARAMETERS as u32 + 1)? as usize); }
            self.asks("]")?;
        }
        self.asks("=")?;
        let mut all = Vec::new();
        if array {
            self.asks("{")?;
            loop {
                all.extend(self.bound(true)?);
                if !self.takes(",") { break; }
            }
            self.asks("}")?;
            if size.is_some_and(|n| n != all.len()) {
                return Err((at, format!("{name} is given {} parameters", all.len())));
            }
        } else {
            all = self.bound(false)?;
        }
        self.parameters += all.len();
        if self.parameters > PARAMETERS {
            return Err((at, format!("more than {PARAMETERS} parameters")));
        }
        self.names.push((name, if array { Name::Array(all, None) } else { Name::Parameter(all) }));
        Ok(())
    }

    /// The components after a register, one of them for all four where a scalar is read.
    fn picked(&mut self, scalar: bool) -> Read<[u8; 4]> {
        if !self.takes(".") {
            return if scalar { self.wrong("a component is to be named") } else { Ok([0, 1, 2, 3]) };
        }
        let at = self.here();
        let name = self.name()?;
        match (letters(name), name.len()) {
            (Some(one), 1) => Ok([one[0]; 4]),
            (Some(all), 4) if !scalar => Ok(all),
            _ => Err((at, "a swizzle is one component or four".into())),
        }
    }

    fn register(&mut self) -> Read<From> {
        let at = self.here();
        let first = self.all.get(self.at).copied();
        match first.map(|one| (one.kind, one.text)) {
            Some((Kind::Name, "vertex" | "fragment")) => self.attribute(),
            Some((Kind::Name, "program" | "state")) | Some((Kind::Sign, "{"))
            | Some((Kind::Whole | Kind::Number, _)) => Ok(From::Parameter(self.bound(false)?[0])),
            _ => {
                let n = self.known()?;
                match self.names[n].1.clone() {
                    Name::Temporary(k) => Ok(From::Temporary(k)),
                    Name::Attribute(from) => Ok(from),
                    Name::Parameter(all) => Ok(From::Parameter(all[0])),
                    Name::Array(all, kept) => self.element(n, all, kept),
                    _ => Err((at, "no register that can be read".into())),
                }
            }
        }
    }

    fn element(&mut self, n: usize, all: Vec<Bound>, kept: Option<usize>) -> Read<From> {
        self.asks("[")?;
        if self.all.get(self.at).is_some_and(|one| one.kind == Kind::Whole) {
            let k = self.whole_number(all.len() as u32)?;
            self.asks("]")?;
            return Ok(From::Parameter(all[k as usize]));
        }
        let at = self.here();
        let address = self.known()?;
        if !matches!(self.names[address].1, Name::Address) {
            return Err((at, "the address register or a number is to be here".into()));
        }
        self.one_of(&["x"])?;
        let minus = self.is("-");
        let offset = if self.takes("-") || self.takes("+") {
            self.whole_number(64 + !minus as u32 * (PARAMETERS as u32 - 64) + minus as u32)? as i32
        } else {
            0
        };
        self.asks("]")?;
        let array = kept.unwrap_or_else(|| {
            self.program.arrays.push(all.clone());
            self.program.arrays.len() - 1
        });
        self.names[n].1 = Name::Array(all, Some(array));
        Ok(From::Relative { array, offset: if minus { -offset } else { offset } })
    }

    fn source(&mut self, scalar: bool) -> Read<Source> {
        let minus = self.takes("-");
        if !minus { self.takes("+"); }
        let literal = self.all.get(self.at)
            .is_some_and(|one| matches!(one.kind, Kind::Whole | Kind::Number));
        let from = self.register()?;
        // A number by itself has the same in each.
        let pick = self.picked(scalar && !literal)?;
        Ok(Source { from, pick, minus: [minus; 4] })
    }

    fn destination(&mut self, op: &str) -> Read<(To, u8)> {
        let at = self.here();
        let to = if self.takes("result") {
            self.result()?
        } else {
            let n = self.known()?;
            match self.names[n].1 {
                Name::Temporary(k) => To::Temporary(k),
                Name::Address => To::Address,
                Name::Output(to) => to,
                _ => return Err((at, "no register that can be written".into())),
            }
        };
        if (op == "ARL") != (to == To::Address) {
            return Err((at, "ARL writes the address register, and nothing else does".into()));
        }
        if !self.takes(".") {
            return if op == "ARL" { self.wrong("a component is to be named") } else { Ok((to, 15)) };
        }
        let at = self.here();
        let name = self.name()?;
        let mut mask = 0u8;
        for &k in letters(name).iter().flat_map(|all| &all[..name.len()]) {
            if mask >> k != 0 { mask = 0; break; }
            mask |= 1 << k;
        }
        if mask == 0 || (op == "ARL" && mask != 1) {
            return Err((at, "a mask has each component once, in order".into()));
        }
        Ok((to, mask))
    }

    fn instruction(&mut self) -> Read<()> {
        let at = self.here();
        let name = self.name()?;
        let vertex = self.program.vertex;
        let cut = name.strip_suffix("_SAT").filter(|_| !vertex);
        let Some((op, count, scalar)) = shape(cut.unwrap_or(name), vertex)
            .filter(|one| cut.is_none() || one.0 != "KIL") else {
            return Err((at, format!("{name} is no instruction here")));
        };
        if self.program.body.len() == INSTRUCTIONS {
            return Err((at, format!("more than {INSTRUCTIONS} instructions")));
        }
        let mut one = Instruction {
            op, saturate: cut.is_some(), to: To::Nothing, mask: 0, sources: Vec::new(), sampled: None,
        };
        if op != "KIL" {
            (one.to, one.mask) = self.destination(op)?;
            self.asks(",")?;
        }
        if op == "SWZ" {
            let minus = self.takes("-");
            if !minus { self.takes("+"); }
            let from = self.register()?;
            self.asks(",")?;
            let mut source = Source { from, pick: [0; 4], minus: [minus; 4] };
            for k in 0..4 {
                if k != 0 { self.asks(",")?; }
                let less = self.takes("-");
                if !less { self.takes("+"); }
                let token = self.next()?;
                source.minus[k] ^= less;
                source.pick[k] = match (token.text, letters(token.text)) {
                    ("0", _) => ZERO,
                    ("1", _) => ONE,
                    (_, Some(all)) if token.text.len() == 1 => all[0],
                    _ => return Err((token.at, "a component, 0 or 1 is to be here".into())),
                };
            }
            one.sources.push(source);
        } else {
            for k in 0..count {
                if k != 0 { self.asks(",")?; }
                let source = self.source(scalar)?;
                one.sources.push(source);
            }
        }
        if matches!(op, "TEX" | "TXB" | "TXP") {
            self.asks(",")?;
            self.asks("texture")?;
            let unit = self.perhaps(16)? as usize;
            self.asks(",")?;
            let at = self.here();
            let name = self.name()?;
            let Some(&target) = ["1D", "2D", "3D", "CUBE", "RECT"].iter().find(|&&t| t == name)
            else {
                return Err((at, format!("{name} is no target of a texture")));
            };
            let other = self.program.body.iter().filter_map(|one| one.sampled)
                .any(|one| one.unit == unit && one.target != target);
            if other {
                return Err((at, format!("texture[{unit}] is read as two targets")));
            }
            one.sampled = Some(Sampled { unit, target });
        }
        self.program.body.push(one);
        Ok(())
    }
}

/// The components a word of up to four letters names, all of one of the two sets.
fn letters(name: &str) -> Option<[u8; 4]> {
    if name.is_empty() || name.len() > 4 {
        return None;
    }
    ["xyzw", "rgba"].iter().find_map(|set| {
        let mut all = [0; 4];
        for (to, letter) in all.iter_mut().zip(name.chars()) {
            *to = set.find(letter)? as u8;
        }
        Some(all)
    })
}

/// Whether a vertex program leaves the position to the fixed stage, asked of one read before.
pub fn invariant(text: &str) -> bool {
    let mut rest = text.trim_start().strip_prefix("!!ARBvp1.0").unwrap_or("");
    loop {
        rest = rest.trim_start();
        if rest.starts_with('#') {
            rest = rest.split_once(['\n', '\r']).map_or("", |one| one.1);
        } else if let Some((option, after)) =
            rest.strip_prefix("OPTION").and_then(|one| one.split_once(';'))
        {
            if option.contains("ARB_position_invariant") { return true; }
            rest = after;
        } else {
            return false;
        }
    }
}
