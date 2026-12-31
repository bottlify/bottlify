/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// A state block is an ordinary command list with a fixed set of destinations.
// COM keeps resource references, Rust captures the numeric fields here and
// replays the resulting packet using the same validation as the render ring.
use super::*;

fn registers(slot: u32, start: u32, count: u32, words: &mut [u32]) -> Checked<()> {
    let pixel = matches!(
        slot,
        SETPIXELSHADERCONSTANTF | SETPIXELSHADERCONSTANTI | SETPIXELSHADERCONSTANTB
    );
    let float = matches!(slot, SETVERTEXSHADERCONSTANTF | SETPIXELSHADERCONSTANTF);
    let boolean = matches!(slot, SETVERTEXSHADERCONSTANTB | SETPIXELSHADERCONSTANTB);
    let limit = if !float {
        16
    } else if pixel {
        224
    } else {
        stages::vertex_limit() as u32
    };
    let width = if boolean { 1 } else { 4 };
    if start > limit || count > limit - start || words.len() != count as usize * width {
        return Err(INVALID);
    }
    unsafe {
        let ptr = if float {
            stages::constant_words(pixel as u32)
        } else {
            stages::extra_constant_words(pixel as u32, boolean as u32)
        };
        // The SWVP extension is stored separately, including for a
        // single Set spanning both c255 and c256.
        let low = if float && !pixel {
            words.len().min(256usize.saturating_sub(start as usize) * width)
        } else {
            words.len()
        };
        if low != 0 {
            words[..low].copy_from_slice(core::slice::from_raw_parts(
                ptr.add(start as usize * width), low,
            ));
        }
        let high = words.len() - low;
        if high != 0 {
            let offset = (start as usize).saturating_sub(256) * width;
            words[low..].copy_from_slice(core::slice::from_raw_parts(
                stages::high_words().add(offset), high,
            ));
        }
    }
    Ok(())
}

fn capture(words: &mut [u32]) -> Checked<()> {
    let device = unsafe { &*addr_of!(DEVICE) };
    let mut at = 0;
    while at < words.len() {
        let slot = words[at];
        let bytes = *words.get(at + 1).ok_or(INVALID)? as usize;
        if bytes < 8 || bytes % 4 != 0 || bytes / 4 > words.len() - at {
            return Err(INVALID);
        }
        let next = at + bytes / 4;
        let args = &mut words[at + 2..next];
        let numeric = |table, index, state: u32| {
            let value = unsafe { numeric_state(table, index, state as usize) };
            if value < 0. {
                Err(INVALID)
            } else {
                Ok(value as u32)
            }
        };
        let fixed = |kind, index, out: &mut [u32]| {
            let data = unsafe { fixed::fixed_words(kind, index) };
            if data.is_null() {
                return Err(INVALID);
            }
            out.copy_from_slice(unsafe { core::slice::from_raw_parts(data, out.len()) });
            Ok(())
        };
        match (slot, args) {
            (SETRENDERSTATE, [state, v]) => *v = numeric(0, 0, *state)?,
            (SETSAMPLERSTATE, [sampler, state, v]) => *v = numeric(1, *sampler, *state)?,
            (SETTEXTURESTAGESTATE, [stage, state, v]) => *v = numeric(2, *stage, *state)?,
            (SETSTREAMSOURCEFREQ, [stream, v]) => {
                *v = *device.frequency.get(*stream as usize).ok_or(INVALID)?
            }
            (SETVIEWPORT, [_, v @ ..]) if v.len() == 6 => v.copy_from_slice(&device.view),
            (SETSCISSORRECT, [_, v @ ..]) if v.len() == 4 => v.copy_from_slice(&device.scissor),
            (SETTRANSFORM, [id, _, v @ ..]) if v.len() == 16 => fixed(0, *id, v)?,
            (SETCLIPPLANE, [id, _, v @ ..]) if v.len() == 4 => fixed(1, *id, v)?,
            (SETMATERIAL, [_, v @ ..]) if v.len() == 17 => fixed(2, 0, v)?,
            (SETLIGHT, [id, _, v @ ..]) if v.len() == 26 => fixed(3, *id, v)?,
            (LIGHTENABLE, [id, v]) => {
                let ptr = unsafe { fixed::fixed_words(3, *id) };
                *v = if ptr.is_null() {
                    0
                } else {
                    unsafe { *ptr.add(26) }
                };
            }
            (
                SETVERTEXSHADERCONSTANTF
                | SETPIXELSHADERCONSTANTF
                | SETVERTEXSHADERCONSTANTI
                | SETPIXELSHADERCONSTANTI
                | SETVERTEXSHADERCONSTANTB
                | SETPIXELSHADERCONSTANTB,
                [start, _, count, bits @ ..],
            ) => registers(slot, *start, *count, bits)?,
            // The COM record already contains these values and references.
            (
                SETTEXTURE | SETSTREAMSOURCE | SETINDICES | SETVERTEXDECLARATION | SETFVF
                | SETVERTEXSHADER | SETPIXELSHADER,
                _,
            ) => (),
            _ => return Err(INVALID),
        }
        at = next;
    }
    Ok(())
}

#[no_mangle]
pub unsafe extern "C" fn capture_block(bytes: usize) -> i32 {
    if bytes > capacity() || bytes % 4 != 0 || DEVICE.size[0] == 0 {
        return INVALID;
    }
    capture(&mut (&mut *addr_of_mut!(WORD_ARENA))[..bytes / 4]).map_or_else(|e| e, |_| 0)
}
