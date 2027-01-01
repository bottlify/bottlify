/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The types of GLSL 1.10 to 4.60, their names and the version that brought each name.

use super::prelude::*;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Base {
    Float,
    Int,
    Uint,
    Bool,
    Double,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Dim {
    D1,
    D2,
    D3,
    Cube,
    Rect,
    Buffer,
}

/// A sampler's or an image's shape; `sampled` is what a lookup returns.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Texture {
    pub dim: Dim,
    pub shadow: bool,
    pub array: bool,
    pub ms: bool,
    pub sampled: Base,
}

#[derive(Debug)]
pub struct Field {
    pub name: Rc<str>,
    pub ty: Type,
}

/// Known by its `id`: unique in a shader, negative for the language's own.
#[derive(Debug)]
pub struct Struct {
    pub name: Rc<str>,
    pub fields: Vec<Field>,
    pub id: i32,
}

impl Struct {
    pub fn field(&self, name: &str) -> Option<&Field> {
        self.fields.iter().find(|field| &*field.name == name)
    }
}

#[derive(Clone, Debug)]
pub enum Type {
    Void,
    Scalar(Base),
    Vector(Base, u8),
    Matrix { base: Base, cols: u8, rows: u8 },
    Sampler(Texture),
    Image(Texture),
    Atomic,
    Struct(Rc<Struct>),
    /// A length of 0 is a run-time sized array: a buffer block's last member.
    Array(Rc<(Type, u32)>),
}

impl PartialEq for Type {
    fn eq(&self, other: &Type) -> bool {
        match (self, other) {
            (Type::Void, Type::Void) | (Type::Atomic, Type::Atomic) => true,
            (Type::Scalar(a), Type::Scalar(b)) => a == b,
            (Type::Vector(a, n), Type::Vector(b, m)) => a == b && n == m,
            (Type::Matrix { base: a, cols: c, rows: r }, Type::Matrix { base, cols, rows }) => {
                a == base && c == cols && r == rows
            }
            (Type::Sampler(a), Type::Sampler(b)) | (Type::Image(a), Type::Image(b)) => a == b,
            (Type::Struct(a), Type::Struct(b)) => a.id == b.id && a.name == b.name,
            (Type::Array(a), Type::Array(b)) => a.1 == b.1 && a.0 == b.0,
            _ => false,
        }
    }
}

pub const FLOAT: Type = Type::Scalar(Base::Float);
pub const INT: Type = Type::Scalar(Base::Int);
pub const UINT: Type = Type::Scalar(Base::Uint);
pub const BOOL: Type = Type::Scalar(Base::Bool);
pub const DOUBLE: Type = Type::Scalar(Base::Double);
pub const VEC2: Type = Type::Vector(Base::Float, 2);
pub const VEC3: Type = Type::Vector(Base::Float, 3);
pub const VEC4: Type = Type::Vector(Base::Float, 4);

/// A vector of `size` components, the scalar for one.
pub fn vector(base: Base, size: u8) -> Type {
    if size == 1 { Type::Scalar(base) } else { Type::Vector(base, size) }
}

pub fn matrix(base: Base, cols: u8, rows: u8) -> Type {
    Type::Matrix { base, cols, rows }
}

pub fn array(element: Type, length: u32) -> Type {
    Type::Array(Rc::new((element, length)))
}

impl Type {
    /// The scalar a scalar, vector or matrix is made of.
    pub fn base(&self) -> Option<Base> {
        match self {
            Type::Scalar(base) | Type::Vector(base, _) | Type::Matrix { base, .. } => Some(*base),
            _ => None,
        }
    }

    /// How many scalars a scalar, vector or matrix holds; zero for anything else.
    pub fn components(&self) -> usize {
        match self {
            Type::Scalar(_) => 1,
            Type::Vector(_, size) => *size as usize,
            Type::Matrix { cols, rows, .. } => *cols as usize * *rows as usize,
            _ => 0,
        }
    }

    /// The attribute locations a column takes: a dvec3's and a dvec4's two, any other's one.
    pub fn column_slots(&self) -> usize {
        let rows = match self {
            Type::Matrix { base: Base::Double, rows, .. } => *rows,
            Type::Vector(Base::Double, size) => *size,
            _ => 1,
        };
        if rows > 2 { 2 } else { 1 }
    }

    fn holds(&self, leaf: fn(&Type) -> bool) -> bool {
        match self {
            Type::Array(array) => array.0.holds(leaf),
            Type::Struct(made) => made.fields.iter().any(|field| field.ty.holds(leaf)),
            _ => leaf(self),
        }
    }

    pub fn holds_sampler(&self) -> bool {
        self.holds(|ty| matches!(ty, Type::Sampler(_)))
    }

    /// Whether it is or holds a sampler, an image or an atomic counter.
    pub fn holds_opaque(&self) -> bool {
        self.holds(|ty| matches!(ty, Type::Sampler(_) | Type::Image(_) | Type::Atomic))
    }

    /// The element of an array, of arrays of arrays too; itself for anything else.
    pub fn innermost(&self) -> &Type {
        match self {
            Type::Array(array) => array.0.innermost(),
            _ => self,
        }
    }

    pub fn is_array(&self) -> bool {
        matches!(self, Type::Array(_))
    }

    /// Whether `+` and its like take it.
    pub fn numeric(&self) -> bool {
        self.base().is_some_and(|base| base != Base::Bool)
    }

    /// An int or a uint, or a vector of them.
    pub fn integral(&self) -> bool {
        !matches!(self, Type::Matrix { .. })
            && matches!(self.base(), Some(Base::Int | Base::Uint))
    }
}

fn prefix(base: Base) -> &'static str {
    match base {
        Base::Float => "",
        Base::Int => "i",
        Base::Uint => "u",
        Base::Bool => "b",
        Base::Double => "d",
    }
}

/// The GLSL spelling, as an info log has it.
impl fmt::Display for Type {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Type::Void => f.write_str("void"),
            Type::Scalar(base) => f.write_str(match base {
                Base::Float => "float",
                Base::Int => "int",
                Base::Uint => "uint",
                Base::Bool => "bool",
                Base::Double => "double",
            }),
            Type::Vector(base, size) => write!(f, "{}vec{size}", prefix(*base)),
            Type::Matrix { base, cols, rows } => {
                write!(f, "{}mat{cols}", prefix(*base))?;
                if cols == rows { Ok(()) } else { write!(f, "x{rows}") }
            }
            Type::Sampler(t) | Type::Image(t) => {
                let kind = if matches!(self, Type::Image(_)) { "image" } else { "sampler" };
                let dim = SHAPES.iter().find(|shape| shape.1 == t.dim).map_or("", |s| s.0);
                write!(f, "{}{kind}{dim}", prefix(t.sampled))?;
                for (on, text) in [(t.ms, "MS"), (t.array, "Array"), (t.shadow, "Shadow")] {
                    if on {
                        f.write_str(text)?;
                    }
                }
                Ok(())
            }
            Type::Atomic => f.write_str("atomic_uint"),
            Type::Struct(made) => f.write_str(&made.name),
            Type::Array(array) if array.1 == 0 => write!(f, "{}[]", array.0),
            Type::Array(array) => write!(f, "{}[{}]", array.0, array.1),
        }
    }
}

/// The shapes: the suffix, the dimension, whether an array and multisampled, the version of
/// the float sampler (integer samplers came with 1.30 at the earliest, images with 4.20), and
/// of its shadow form, 0 where it has none.
const SHAPES: [(&str, Dim, bool, bool, u32, u32); 11] = [
    ("1D", Dim::D1, false, false, 110, 110),
    ("2D", Dim::D2, false, false, 110, 110),
    ("3D", Dim::D3, false, false, 110, 0),
    ("Cube", Dim::Cube, false, false, 110, 130),
    ("2DRect", Dim::Rect, false, false, 140, 140),
    ("Buffer", Dim::Buffer, false, false, 140, 0),
    ("1DArray", Dim::D1, true, false, 130, 130),
    ("2DArray", Dim::D2, true, false, 130, 130),
    ("2DMS", Dim::D2, false, true, 150, 0),
    ("2DMSArray", Dim::D2, true, true, 150, 0),
    ("CubeArray", Dim::Cube, true, false, 400, 400),
];

fn opaque(name: &str) -> Option<(Type, u32)> {
    let (sampled, rest) = match name.as_bytes().first()? {
        b'i' if !name.starts_with("image") => (Base::Int, &name[1..]),
        b'u' => (Base::Uint, &name[1..]),
        _ => (Base::Float, name),
    };
    let image = rest.strip_prefix("image");
    let suffix = image.or_else(|| rest.strip_prefix("sampler"))?;
    let plain = suffix.strip_suffix("Shadow");
    let shape = SHAPES.iter().find(|shape| shape.0 == plain.unwrap_or(suffix))?;
    let texture = Texture {
        dim: shape.1,
        shadow: plain.is_some(),
        array: shape.2,
        ms: shape.3,
        sampled,
    };
    if image.is_some() {
        return plain.is_none().then_some((Type::Image(texture), 420));
    }
    if plain.is_some() {
        return (sampled == Base::Float && shape.5 != 0)
            .then_some((Type::Sampler(texture), shape.5));
    }
    let since = if sampled == Base::Float { shape.4 } else { shape.4.max(130) };
    Some((Type::Sampler(texture), since))
}

/// The type a basic type's name names, and the version that brought the name. The non-square
/// matrices are 1.20's; a 1.10 shader has them too, as the drivers of the time gave them.
pub fn basic_type(name: &str) -> Option<(Type, u32)> {
    let found = match name {
        "void" => (Type::Void, 110),
        "float" => (FLOAT, 110),
        "int" => (INT, 110),
        "bool" => (BOOL, 110),
        "uint" => (UINT, 130),
        "double" => (DOUBLE, 400),
        "atomic_uint" => (Type::Atomic, 420),
        _ => {
            let size = |byte: u8| (b'2'..=b'4').contains(&byte).then(|| byte - b'0');
            if let Some(at) = name.find("vec") {
                let (base, since) = match &name[..at] {
                    "" => (Base::Float, 110),
                    "i" => (Base::Int, 110),
                    "b" => (Base::Bool, 110),
                    "u" => (Base::Uint, 130),
                    "d" => (Base::Double, 400),
                    _ => return None,
                };
                let [digit] = name.as_bytes()[at + 3..] else { return None };
                return Some((Type::Vector(base, size(digit)?), since));
            }
            let (base, since, rest) = match name.strip_prefix('d') {
                Some(rest) => (Base::Double, 400, rest),
                None => (Base::Float, 110, name),
            };
            let Some(dims) = rest.strip_prefix("mat") else { return opaque(name) };
            let (cols, rows) = match *dims.as_bytes() {
                [n] => (size(n)?, size(n)?),
                [c, b'x', r] => (size(c)?, size(r)?),
                _ => return None,
            };
            (matrix(base, cols, rows), since)
        }
    };
    Some(found)
}
