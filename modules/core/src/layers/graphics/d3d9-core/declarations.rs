/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Keep original D3DVERTEXELEMENT9 words even for layouts that require a
// programmable vertex shader. Only representable fixed layouts may draw here.
use super::{Checked, FULL, INVALID};
use core::ptr::{addr_of, addr_of_mut};

const ELEMENTS: usize = 64;
const WIDTHS: [u32; 17] = [4, 8, 12, 16, 4, 4, 4, 8, 4, 4, 8, 4, 4, 4, 4, 4, 8];
#[derive(Clone, Copy)]
pub struct Declaration {
    id: u32,
    fvf: u32,
    len: usize,
    words: [u32; ELEMENTS * 2],
}
const EMPTY: Declaration = Declaration {
    id: 0,
    fvf: 0,
    len: 0,
    words: [0; ELEMENTS * 2],
};
static mut LIST: [Declaration; 4096] = [EMPTY; 4096];
static mut INPUT: [u32; ELEMENTS * 2 + 2] = [0; ELEMENTS * 2 + 2];

pub fn resolve(id: u32) -> Checked<u32> {
    if id == 0 {
        return Ok(0);
    }
    let list = unsafe { &*addr_of!(LIST) };
    list.iter()
        .find(|d| d.id == id)
        .map(|d| d.fvf)
        .ok_or(INVALID)
}
pub unsafe fn reset() {
    for d in &mut *addr_of_mut!(LIST) {
        d.id = 0;
    }
}
#[no_mangle]
pub extern "C" fn decl_input() -> *mut u32 {
    addr_of_mut!(INPUT).cast()
}
#[no_mangle]
pub extern "C" fn decl_capacity() -> usize {
    (ELEMENTS + 1) * 8
}
#[no_mangle]
pub unsafe extern "C" fn create_declaration(id: u32, bytes: usize) -> i32 {
    if id == 0 || bytes > decl_capacity() || bytes % 8 != 0 || resolve(id).is_ok() {
        return INVALID;
    }
    let mut words = &(&*addr_of!(INPUT))[..bytes / 4];
    if words.ends_with(&[255, 17]) {
        words = &words[..words.len() - 2];
    }
    if words.len() > ELEMENTS * 2 {
        return INVALID;
    }
    // Match validateElements. Empty declarations are valid objects. Semantics
    // must be distinct, but the same bytes can supply multiple semantics and
    // offsets need not be sorted. widths() computes each stream's maximum end.
    let mut seen = [0u64; 14 * 4];
    for elt in words.chunks_exact(2) {
        let stream = (elt[0] & 65535) as usize;
        let offset = elt[0] >> 16;
        let kind = (elt[1] & 255) as usize;
        let method = (elt[1] >> 8) & 255;
        let usage = (elt[1] >> 16) & 255;
        if stream >= 16 || kind >= WIDTHS.len() || offset % 4 != 0 || method > 6 || usage > 13 {
            return INVALID;
        }
        let key = ((usage << 8) | (elt[1] >> 24)) as usize;
        let mask = 1u64 << (key % 64);
        let chunk = &mut seen[key / 64];
        if *chunk & mask != 0 {
            return INVALID;
        }
        *chunk |= mask;
    }
    let Some(d) = (&mut *addr_of_mut!(LIST)).iter_mut().find(|d| d.id == 0) else {
        return FULL;
    };
    d.id = id;
    d.len = words.len() / 2;
    d.words[..words.len()].copy_from_slice(words);
    d.fvf = match words {
        [0, 2] => 0x2,
        [0, 2, 0xc0000, 0x50001] => 0x102,
        [0, 2, 0xc0000, 0xa0004] => 0x42,
        [0, 2, 0xc0000, 0xa0004, 0x100000, 0x50001] => 0x142,
        [0, 2, 0xc0000, 0x30002] => 0x12,
        [0, 2, 0xc0000, 0x30002, 0x180000, 0xa0004] => 0x52,
        [0, 2, 0xc0000, 0x30002, 0x180000, 0x50001] => 0x112,
        [0, 2, 0xc0000, 0x30002, 0x180000, 0xa0004, 0x1c0000, 0x50001] => 0x152,
        [0, 0x90003] => 0x4,
        [0, 0x90003, 0x100000, 0x50001] => 0x104,
        [0, 0x90003, 0x100000, 0xa0004] => 0x44,
        [0, 0x90003, 0x100000, 0xa0004, 0x140000, 0x50001] => 0x144,
        _ => fixed_fvf(words),
    };
    0
}
// These attributes may share a layout with the fixed stage. Retain the
// original declaration for programmable draws and leave their offsets intact.
fn fixed_ignores(element: u32) -> bool {
    matches!((element >> 16) & 255, 6..=8 | 11..=13)
}

// Width in components after vertex fetch. A half2 occupies just one DWORD,
// but its homogeneous transform appends the 1 after the second component.
pub fn texcoord_width(kind: u32) -> u32 {
    match kind {
        0..=3 => kind + 1,
        9 | 11 | 15 => 2,
        8 | 10 | 12 | 16 => 4,
        // Integers reach the GPU as such, and a D3DCOLOR blue first: the fixed stages read neither.
        _ => 0,
    }
}

fn fixed_fvf(words: &[u32]) -> u32 {
    let mut fvf = 0;
    let mut coords = 0;
    let mut blended = false;
    for pair in words.chunks_exact(2) {
        if fixed_ignores(pair[1]) {
            continue;
        }
        fvf |= match pair[1] {
            2 if pair[0] & 65535 == 0 => 2,
            3 if pair[0] & 65535 == 0 => 0x4002,
            0x90003 if pair[0] & 65535 == 0 => 4,
            // Floating-point and normalized vertex colors can feed
            // the same vec4 input. Only D3DCOLOR has blue first.
            0xa0000..=0xa0004 | 0xa0008..=0xa000c | 0xa000f | 0xa0010 => 64,
            0x10a0000..=0x10a0004 | 0x10a0008..=0x10a000c | 0x10a000f | 0x10a0010 => 128,
            0x30002 | 0x30003 | 0x30008 | 0x3000a | 0x3000c | 0x30010 => 16,
            0x40000 => 32,
            // What only a blended vertex has: weights, indices, a second position and normal.
            kind if matches!(kind >> 16, 1 | 2 | 0x100 | 0x103) => {
                blended = true;
                0
            }
            kind if (kind >> 16) & 255 == 5 && kind >> 24 < 8
                && texcoord_width(kind & 65535) != 0 => {
                    coords = coords.max((kind >> 24) + 1);
                    0
                }
            _ => return u32::MAX,
        };
    }
    // A vertex in the window already is not blended: its shader has all of it as it is.
    if fvf & 14 == 2 || fvf & 30 == 4 && !blended {
        fvf | (coords << 8)
    } else {
        u32::MAX
    }
}

#[no_mangle]
pub unsafe extern "C" fn fixed_attributes(id: u32, blended: u32) -> *const u32 {
    static mut ATTRS: [[u32; 2]; 15] = [[0, 255]; 15];
    let Ok(d) = declaration(id) else {
        return core::ptr::null();
    };
    let [second, third] = d.blended(blended);
    ATTRS = [
        d.attribute(if d.fvf & 4 != 0 { 9 } else { 0 }),
        d.attribute(10),
        d.attribute(3),
        d.attribute(0x10a),
        d.attribute(5),
        d.attribute(0x105),
        d.attribute(4),
        d.attribute(0x205),
        d.attribute(0x305),
        d.attribute(0x405),
        d.attribute(0x505),
        d.attribute(0x605),
        d.attribute(0x705),
        second,
        third,
    ];
    // Fixed-function POSITION reads xyz and supplies 1 for w. Preserve the
    // original four-float declaration for stride checks and vertex shaders.
    if d.fvf & 0x400e == 0x4002 {
        ATTRS[0][1] = 2;
    }
    addr_of!(ATTRS).cast()
}
/// Where a vertex of an FVF has each location, as `fixed_attributes` says it of a declaration. The
/// draw's key tells what it carries; `sets`: whether its texture coordinates are read.
#[no_mangle]
pub unsafe extern "C" fn fvf_attributes(key: u32, fvf: u32, shaded: u32, sets: u32,
    blended: u32) -> *const u32 {
    static mut ATTRS: [[u32; 2]; 15] = [[0, 255]; 15];
    let screen = key & 16 != 0;
    let fvf_read = if shaded != 0 { 0 } else { fvf };
    let mut attrs = [[0, 255]; 15];
    attrs[0][1] = if screen { 3 } else { 2 };
    // XYZW occupies four floats. XYZB1..5 put one to five DWORDs before NORMAL and the colors,
    // even with packed indices.
    let position = fvf_read & 14;
    let mut offset = if screen || fvf_read & 0x4000 != 0 {
        16
    } else if position >= 6 {
        12 + (position - 4) * 2
    } else {
        12
    };
    if let (true, Ok((d, _))) = (blended != 0, from_fvf(fvf)) {
        [attrs[13], attrs[14]] = d.blended(blended);
    }
    let mut put = |location: u32, kind: u32, bytes: u32| {
        attrs[location as usize] = [offset << 16, kind];
        offset += bytes;
    };
    if fvf_read & 16 != 0 {
        put(2, 2, 12);
    }
    if fvf_read & 32 != 0 {
        put(6, 0, 4);
    }
    let colored = key & 0x100_0000 == 0;
    if colored {
        put(1, 4, 4);
    }
    if fvf_read & 128 != 0 {
        put(3, 4, 4);
    }
    if key & 0x200_0000 != 0 {
        if shaded != 0 {
            put(1 + colored as u32, 1, 8);
        } else if sets != 0 {
            for i in 0..(fvf >> 8 & 15).min(8) {
                let size = ((fvf >> (16 + 2 * i) & 3) + 1) & 3;
                put(if i < 2 { 4 + i } else { 5 + i }, size, (size + 1) * 4);
            }
        }
    }
    ATTRS = attrs;
    addr_of!(ATTRS).cast()
}
#[no_mangle]
pub unsafe extern "C" fn bound_declaration() -> u32 {
    super::DEVICE.bindings.declaration
}

#[no_mangle]
pub unsafe extern "C" fn release_declaration(id: u32) -> i32 {
    if id == 0 {
        return INVALID;
    }
    let Some(d) = (&mut *addr_of_mut!(LIST)).iter_mut().find(|d| d.id == id) else {
        return INVALID;
    };
    d.id = 0;
    0
}

// A second position, and with 3 a second normal, which a vertex is tweened to.
const SECOND: u32 = 0x100;
/// What the fixed stages make a vertex of besides its own position and normal.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Blend {
    None,
    // Between two positions and normals, by D3DRS_TWEENFACTOR.
    Tween,
    // Of `count` world matrices by weights, by `indexed` those the vertex names. `swapped`: the
    // weights are a colour's, red the first.
    Worlds { count: u32, indexed: bool, swapped: bool },
}
impl Blend {
    pub const INDEXED: u32 = 2;
    pub const TWEEN: u32 = 4;
    // What a pipeline is made by. Above it: the matrices its shader has room for.
    pub fn key(self) -> u32 {
        match self {
            Self::None => 0,
            Self::Tween => Self::TWEEN,
            Self::Worlds { indexed, .. } => 1 | if indexed { Self::INDEXED } else { 0 },
        }
    }
    // By D3DRS_VERTEXBLEND and D3DRS_INDEXEDVERTEXBLENDENABLE, no more weights than the vertex has.
    pub fn of(id: u32, fvf: u32, asked: u32, by_index: bool) -> Checked<Self> {
        let made;
        let d = if id != 0 { declaration(id)? } else { made = from_fvf(fvf)?.0; &made };
        if asked == 255 {
            return Ok(if d.attribute(SECOND)[1] == 255 { Self::None } else { Self::Tween });
        }
        let indexed = by_index && matches!(d.attribute(2)[1], 4 | 5);
        let kind = d.attribute(1)[1];
        let has = match kind {
            255 => 0,
            4 => 4,
            _ if texcoord_width(kind) != 0 => texcoord_width(kind),
            _ => return Err(super::UNSUPPORTED),
        };
        let weights = match asked { 1..=3 => asked.min(has), 256 => 0, _ => return Ok(Self::None) };
        Ok(if weights == 0 && !indexed { Self::None } else {
            Self::Worlds { count: weights + 1, indexed, swapped: kind == 4 }
        })
    }
}

pub fn declaration(id: u32) -> Checked<&'static Declaration> {
    if id == 0 {
        return Err(INVALID);
    }
    unsafe { &*addr_of!(LIST) }
        .iter()
        .find(|d| d.id == id)
        .ok_or(INVALID)
}
// Each element must lie wholly inside one of the two vertex bindings.
pub fn fits_records(id: u32, stride: u32) -> Checked<bool> {
    let d = declaration(id)?;
    Ok(d.words[..2 * d.len].chunks_exact(2).all(|pair| {
        if pair[0] & 65535 != 0 {
            return true;
        }
        let offset = pair[0] >> 16;
        let end = offset + WIDTHS[(pair[1] & 255) as usize];
        end <= stride || (offset >= stride && end <= 2 * stride)
    }))
}

pub fn widths(id: u32, programmable: bool) -> Checked<[u32; 16]> {
    let d = declaration(id)?;
    let mut width = [0u32; 16];
    for pair in d.words[..2 * d.len].chunks_exact(2) {
        if !programmable && fixed_ignores(pair[1]) {
            continue;
        }
        if !matches!(pair[1] & 65535, 0..=12 | 15 | 16) {
            return Err(super::UNSUPPORTED);
        }
        let n = (pair[0] & 65535) as usize;
        width[n] = width[n].max((pair[0] >> 16) + WIDTHS[(pair[1] & 255) as usize]);
    }
    Ok(width)
}
impl Declaration {
    // UP omits all secondary streams. A streamed draw can omit just one.
    // Keep COLOR0/1 declared, since deleting the semantic selects a different
    // material or shader default. The zero-stride buffer holds one DWORD.
    pub fn zero_inputs(&self, missing: Option<u32>, points: bool, programmable: bool) -> bool {
        self.words[..2 * self.len].chunks_exact(2).all(|pair| {
            let stream = pair[0] & 65535;
            stream == 0
                || (!programmable && fixed_ignores(pair[1]))
                || missing.is_some_and(|target| stream != target)
                || (pair[0] >> 16 == 0
                    && match pair[1] {
                        0x40000 => points,
                        0xa0004 | 0x10a0004 => true,
                        _ => false,
                    })
        })
    }

    pub fn semantics(&self) -> impl Iterator<Item = u32> + '_ {
        self.words[..2 * self.len]
            .chunks_exact(2)
            .map(|p| p[1] >> 16)
    }

    // The two locations a blended vertex has more. What its shader has no use for is read of the
    // position, and a normal with no second one is its own.
    fn blended(&self, key: u32) -> [[u32; 2]; 2] {
        let or = |semantics: &[u32]| semantics.iter().map(|&s| self.attribute(s))
            .find(|place| place[1] != 255).unwrap_or([0, 255]);
        if key & Blend::TWEEN != 0 {
            [or(&[SECOND]), or(&[SECOND | 3, 3, 0])]
        } else if key & Blend::INDEXED != 0 {
            // A colour's four bytes name matrices in their order in memory.
            [or(&[1, 0]), [self.attribute(2)[0], 5]]
        } else {
            [if key != 0 { or(&[1]) } else { [0, 255] }, [0, 255]]
        }
    }
    pub fn attribute(&self, semantic: u32) -> [u32; 2] {
        for pair in self.words[..2 * self.len].chunks_exact(2) {
            if pair[1] >> 16 == semantic {
                return [pair[0], pair[1] & 65535];
            }
        }
        [0, 255]
    }
}

// SetFVF binds a declaration too. Expand at specialization time rather than
// reserving a device handle for every possible combination of fields.
pub fn from_fvf(fvf: u32) -> Checked<(Declaration, u32)> {
    let count = (fvf >> 8) & 15;
    if count > 8 || fvf & 14 == 0 {
        return Err(INVALID);
    }
    let mut decl = EMPTY;
    let mut offset = 0;
    let mut push = |ty: u32, semantic: u32| {
        decl.words[decl.len * 2] = offset << 16;
        decl.words[decl.len * 2 + 1] = ty | (semantic << 16);
        decl.len += 1;
        offset += WIDTHS[ty as usize];
    };
    let pos = fvf & 14;
    if fvf & 0x4002 == 0x4002 {
        push(3, 0);
    } else if pos == 4 {
        push(3, 9);
    } else {
        push(2, 0);
        if pos >= 6 {
            let indices = fvf & 0x9000 != 0;
            let weights = pos / 2 - 2 - indices as u32;
            // Direct3D9's XYZB2 | LASTBETA_D3DCOLOR has packed weights
            // and byte indices. XYZB5 without LASTBETA ends in a float index.
            if pos == 8 && fvf & 0x8000 != 0 {
                push(4, 1);
                push(5, 2);
            } else {
                if weights > 0 {
                    push(weights.min(4) - 1, 1);
                }
                if weights == 5 {
                    push(0, 2);
                } else if indices {
                    push(if fvf & 0x1000 != 0 { 5 } else { 4 }, 2);
                }
            }
        }
    }
    for (flag, ty, sem) in [(16, 2, 3), (32, 0, 4), (64, 4, 10), (128, 4, 266)] {
        if fvf & flag != 0 {
            push(ty, sem);
        }
    }
    for set in 0..count {
        let n = (fvf >> (16 + 2 * set)) & 3;
        push((n + 1) & 3, 5 | (set << 8));
    }
    Ok((decl, offset))
}
