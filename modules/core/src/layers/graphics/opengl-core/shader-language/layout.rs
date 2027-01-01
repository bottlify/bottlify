/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Where a block's members lie: std140 and std430 (OpenGL 4.6, section 7.6.2.2, whose rules the
//! comments number), and the `offset` and `align` of GLSL 4.40.

use super::prelude::*;
use super::types::{Base, Struct, Type};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Packing {
    Std140,
    Std430,
}

/// Where a type lies; the strides are 0 where it has none.
#[derive(Clone, Copy, Default, Debug)]
pub struct Place {
    pub align: u32,
    /// 0 for a run-time sized array: its elements are the buffer's.
    pub size: u32,
    pub array_stride: u32,
    pub matrix_stride: u32,
    pub row_major: bool,
}

/// What a block says of a member.
pub struct Asked<'a> {
    pub name: &'a str,
    pub ty: &'a Type,
    pub row_major: bool,
    pub offset: Option<u32>,
    pub align: Option<u32>,
}

#[derive(Clone, Debug)]
pub struct Member {
    pub name: Rc<str>,
    pub ty: Type,
    pub offset: u32,
    pub place: Place,
}

#[derive(Clone, Debug)]
pub struct Laid {
    pub members: Vec<Member>,
    pub size: u32,
}

fn round_up(value: u32, align: u32) -> u32 {
    value.div_ceil(align).saturating_mul(align)
}

/// Rules 1 to 3: a vector of three aligns as one of four.
fn vector_align(size: u8, scalar: u32) -> u32 {
    [1, 2, 4, 4][size as usize - 1] * scalar
}

pub fn type_place(ty: &Type, packing: Packing, row_major: bool) -> Place {
    let scalar = if ty.base() == Some(Base::Double) { 8 } else { 4 };
    // std140 rounds an array's, a matrix's and a structure's alignment up to a vec4's.
    let rounded = |align| if packing == Packing::Std140 { round_up(align, 16) } else { align };
    match ty {
        Type::Vector(_, size) => {
            let size = *size;
            Place {
                align: vector_align(size, scalar),
                size: size as u32 * scalar,
                ..Place::default()
            }
        }
        // Rules 5 and 7: an array of its columns, or of its rows.
        Type::Matrix { cols, rows, .. } => {
            let (count, size) = if row_major { (*rows, *cols) } else { (*cols, *rows) };
            let align = rounded(vector_align(size, scalar));
            Place { align, size: count as u32 * align, matrix_stride: align, row_major, array_stride: 0 }
        }
        // Rules 4, 6, 8 and 10.
        Type::Array(array) => {
            let element = type_place(&array.0, packing, row_major);
            let align = rounded(element.align);
            let stride = round_up(element.size, align);
            Place {
                align,
                size: stride.saturating_mul(array.1),
                array_stride: stride,
                row_major: element.matrix_stride != 0 && row_major,
                ..element
            }
        }
        // Rule 9.
        Type::Struct(made) => {
            let (align, end) = extent(&struct_members(made, packing, row_major));
            let align = rounded(align);
            Place { align, size: round_up(end, align), ..Place::default() }
        }
        _ => Place { align: scalar, size: scalar, ..Place::default() },
    }
}

fn extent(members: &[Member]) -> (u32, u32) {
    members.iter().fold((1, 0), |(align, end), m| {
        (align.max(m.place.align), end.max(m.offset.saturating_add(m.place.size)))
    })
}

/// The members of a structure inside a block, which say nothing of their places.
pub fn struct_members(made: &Struct, packing: Packing, row_major: bool) -> Vec<Member> {
    let asked = made.fields.iter().map(|field| Asked {
        name: &field.name,
        ty: &field.ty,
        row_major,
        offset: None,
        align: None,
    });
    members(asked, packing).unwrap_or_default()
}

/// Members one after another; an error's text where one is asked to lie where it cannot.
pub fn members<'a>(
    asked: impl Iterator<Item = Asked<'a>>,
    packing: Packing,
) -> Result<Vec<Member>, String> {
    let mut out = Vec::new();
    let mut at = 0u32;
    for one in asked {
        let place = type_place(one.ty, packing, one.row_major);
        let mut align = place.align;
        if let Some(given) = one.align {
            if !given.is_power_of_two() {
                return Err(format!("'align' : {given} is not a power of two"));
            }
            align = align.max(given);
        }
        if let Some(given) = one.offset {
            if given % place.align != 0 {
                return Err(format!(
                    "'offset' : {given} is not a multiple of {}'s alignment {}",
                    one.name, place.align
                ));
            }
            if given < at {
                return Err(format!(
                    "'offset' : {} at {given} overlaps the member before it",
                    one.name
                ));
            }
            at = given;
        }
        let offset = round_up(at, align);
        out.push(Member { name: one.name.into(), ty: one.ty.clone(), offset, place });
        at = offset.saturating_add(place.size);
    }
    Ok(out)
}

/// A block's members and the bytes it takes, padded as a structure's are.
pub fn block<'a>(
    asked: impl Iterator<Item = Asked<'a>>,
    packing: Packing,
) -> Result<Laid, String> {
    let members = members(asked, packing)?;
    let (align, end) = extent(&members);
    let align = if packing == Packing::Std140 { round_up(align, 16) } else { align };
    Ok(Laid { size: round_up(end, align), members })
}
