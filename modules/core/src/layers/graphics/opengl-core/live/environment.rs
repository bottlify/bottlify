/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Fixed texture environment. Store colour in double precision for the guest
//! and gather the four f32 words in the unit only when the shader reads it.
use super::*;

pub(super) const COLOURS: usize = 5400;
fn colour(unit: usize) -> usize {
    if unit < 8 { COLOURS + 8 * unit } else { HIGH_COLOURS + 8 * (unit - 8) }
}
fn field(target: u32, key: u32) -> Option<usize> {
    Some(match (target, key) {
        (0x8861, 0x8862) => 29,
        (0x8500, 0x8501) => 30,
        (0x2300, k) => match k {
            0x2200 => 3,
            0x2201 => 20,
            0x8571 => 4,
            0x8572 => 5,
            0x8573 => 6,
            0xd1c => 7,
            0x8580..=0x8582 => (8 + k - 0x8580) as usize,
            0x8588..=0x858a => (11 + k - 0x8588) as usize,
            0x8590..=0x8592 => (14 + k - 0x8590) as usize,
            0x8598..=0x859a => (17 + k - 0x8598) as usize,
            _ => return None,
        },
        _ => return None,
    })
}
pub fn set(s: &mut State, op: u32, p: &[u32]) -> bool {
    let (start, width) = match op {
        glTexEnvf | glTexEnvi => (2, 1),
        glTexEnvfv => (3, 1),
        1026 => (2, 2),
        _ => return false,
    };
    if p.len() < start + width {
        return false;
    }
    let Some(k) = field(p[0], p[1]) else {
        return fail(s, 0x500);
    };
    let unit = s[UNIT] as usize;
    let t = unit_at(unit);
    let get = |i: usize| {
        let j = start + width * i;
        if width == 2 {
            f64::from_bits(p[j] as u64 | (p[j + 1] as u64) << 32)
        } else if op == glTexEnvi {
            p[j] as i32 as f64
        } else {
            f32::from_bits(p[j]) as f64
        }
    };
    if k == 20 {
        if p.len() < start + width * 4 {
            return fail(s, 0x500);
        }
        for i in 0..4 {
            let v = get(i).clamp(0., 1.);
            let at = colour(unit) + i * 2;
            s[at] = v.to_bits() as u32;
            s[at + 1] = (v.to_bits() >> 32) as u32;
            s[t + 20 + i] = (v as f32).to_bits();
        }
        return true;
    }
    let value = get(0);
    if k == 30 {
        s[t + 30] = value.to_bits() as u32;
        s[t + 31] = (value.to_bits() >> 32) as u32;
        return true;
    }
    let v = value as u32;
    let valid = v as f64 == value
        && match k {
            3 => matches!(v, 0x2100 | 0x2101 | 0x1e01 | 0xbe2 | 0x104 | 0x8570),
            4 | 5 => {
                matches!(v, 0x1e01 | 0x2100 | 0x104 | 0x8574 | 0x8575 | 0x84e7)
                    || (k == 4 && matches!(v, 0x86ae | 0x86af))
            }
            6 | 7 => matches!(v, 1 | 2 | 4),
            8..=13 => matches!(v,0x1702|0x8576..=0x8578|0x84c0..=0x84c3),
            14..=16 => matches!(v, 0x300..=0x303),
            17..=19 => matches!(v, 0x302 | 0x303),
            29 => v <= 1,
            _ => false,
        };
    if !valid {
        return fail(s, if k == 6 || k == 7 { 0x501 } else { 0x500 });
    }
    s[t + k] = v;
    true
}

#[no_mangle]
pub extern "C" fn get_tex_env(s: &mut State, target: u32, key: u32) -> usize {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    let Some(k) = field(target, key) else {
        fail(s, 0x500);
        return 0;
    };
    let unit = s[UNIT] as usize;
    let at = unit_at(unit) + k;
    let dst = read_state::RESULT;
    if k == 20 {
        let src = colour(unit);
        s.copy_within(src..src + 8, dst);
        return 4;
    }
    if k == 30 {
        s.copy_within(at..at + 2, dst);
    } else {
        let bits = (s[at] as f64).to_bits();
        s[dst] = bits as u32;
        s[dst + 1] = (bits >> 32) as u32;
    }
    1
}
