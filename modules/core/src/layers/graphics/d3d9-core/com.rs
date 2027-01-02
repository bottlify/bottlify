/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A played batch has no intervening guest calls, object releases or getters.
//! Publish the bindings still held at its end to the worker's COM adapter.
//! Draws and numeric render state belong only to the Rust device.
use super::*;

const TEXTURES: usize = 0;
const STREAMS: usize = TEXTURES + 21;
const TARGETS: usize = STREAMS + 16;
const DEPTH: usize = TARGETS + 4;
const INDICES: usize = DEPTH + 1;
const DECL: usize = INDICES + 1;
const VS: usize = DECL + 1;
const PS: usize = VS + 1;
const KEYS: usize = PS + 1;
const NONE: u32 = u32::MAX;

// Object indices refer to the caller's original array, including nulls.
// A stream retains its most recent stride and offset on unbind.
type Entry = [u32; 5];
#[repr(C)]
pub struct Changes {
    len: usize,
    entries: [Entry; KEYS + MAX_NAMING + 17],
    at: [usize; KEYS],
    scene: u32,
    unbind: u32,
}
static mut CHANGES: Changes = Changes {
    len: 0,
    entries: [[0; 5]; KEYS + MAX_NAMING + 17],
    at: [0; KEYS],
    scene: 0,
    unbind: 0,
};
static mut ENABLED: bool = false;

#[no_mangle]
pub unsafe extern "C" fn com_changes() -> *const usize {
    ENABLED = true;
    addr_of!(CHANGES).cast()
}

// A part of a packet adds its own after the `before` of those carried out already.
pub unsafe fn begin(before: usize) -> Option<&'static mut Changes> {
    if !ENABLED {
        return None;
    }
    let changes = &mut *addr_of_mut!(CHANGES);
    changes.len = before;
    changes.scene = 0;
    changes.unbind = 0;
    changes.at.fill(usize::MAX);
    Some(changes)
}
pub unsafe fn count() -> usize {
    (*addr_of!(CHANGES)).len
}

impl Changes {
    fn push(&mut self, entry: Entry) -> Checked<()> {
        *self.entries.get_mut(self.len).ok_or(FULL)? = entry;
        self.len += 1;
        Ok(())
    }

    fn set(&mut self, key: usize, entry: Entry) -> Checked<()> {
        let i = *self.at.get(key).ok_or(INVALID)?;
        if i == usize::MAX {
            self.at[key] = self.len;
            self.push(entry)
        } else {
            self.entries[i] = entry;
            Ok(())
        }
    }

    // Only called after validation by Batch::parse.
    pub fn record(&mut self, slot: u32, a: &[u32], index: u32, first: Option<u32>) -> Checked<()> {
        let key = match slot {
            SETTEXTURE => {
                let stage = match a[0] {
                    0..=15 => a[0],
                    256 => 20,
                    257..=260 => a[0] - 241,
                    _ => return Err(INVALID),
                };
                TEXTURES + stage as usize
            }
            SETSTREAMSOURCE => {
                if first.unwrap_or(a[1]) == 0 {
                    self.unbind |= 1 << a[0];
                    return Ok(());
                }
                self.unbind &= !(1 << a[0]);
                return self.set(STREAMS + a[0] as usize, [slot, index, a[0], a[2], a[3]]);
            }
            SETRENDERTARGET => TARGETS + a[0] as usize,
            SETDEPTHSTENCILSURFACE => DEPTH,
            SETINDICES => INDICES,
            SETFVF if a[0] == 0 => return Ok(()),
            SETVERTEXDECLARATION | SETFVF => DECL,
            SETVERTEXSHADER => VS,
            SETPIXELSHADER => PS,
            // The input remains live until syncBindings. Keep the checked inline
            // region in place, never use the original guest pointer in a[1].
            TEXTURE_ADDDIRTYRECT | VOLUMETEXTURE_ADDDIRTYBOX => {
                let at = a[2..].as_ptr() as u32 / 4;
                return self.push([slot, index, at, 0, 0]);
            }
            BUFFER_RENAME => return self.push([slot, index, a[1], 0, 0]),
            BEGINSCENE | ENDSCENE => {
                self.scene = if self.scene == 0 { slot } else { 0 };
                return Ok(());
            }
            DRAWPRIMITIVEUP | DRAWINDEXEDPRIMITIVEUP => {
                if slot == DRAWINDEXEDPRIMITIVEUP {
                    self.set(INDICES, [SETINDICES, NONE, 0, 0, 0])?;
                }
                self.unbind |= 1;
                return Ok(());
            }
            SETSTREAMSOURCEFREQ
            | SETVIEWPORT
            | SETSCISSORRECT
            | SETRENDERSTATE
            | SETTEXTURESTAGESTATE
            | SETSAMPLERSTATE
            | SETMATERIAL
            | SETCLIPPLANE
            | SETLIGHT
            | LIGHTENABLE
            | SETSOFTWAREVERTEXPROCESSING
            | SETTRANSFORM
            | MULTIPLYTRANSFORM
            | SETVERTEXSHADERCONSTANTF
            | SETPIXELSHADERCONSTANTF
            | SETVERTEXSHADERCONSTANTI
            | SETPIXELSHADERCONSTANTI
            | SETVERTEXSHADERCONSTANTB
            | SETPIXELSHADERCONSTANTB
            | CLEAR
            | STRETCHRECT
            | DRAWPRIMITIVE
            | DRAWINDEXEDPRIMITIVE => return Ok(()),
            _ => return Err(UNSUPPORTED),
        };
        self.set(
            key,
            [slot, if slot == SETFVF { NONE } else { index }, a[0], 0, 0],
        )
    }
    pub fn capture(&mut self, id: u32, slot: u32, a: &[u32]) -> Checked<()> {
        // A saved resource uses a stable ID. A ring reference is only valid for this batch.
        let (op, object, stage, value) = match slot {
            SETSTREAMSOURCE => (256, a[1], a[0], a[2]),
            SETTEXTURE => (257, a[1], a[0], 0),
            SETINDICES => (258, a[0], 0, a[1]),
            _ => return Ok(()),
        };
        self.push([op, object | 0x80000000, id, stage, value])
    }
    pub fn legacy_shader(&mut self, slot: u32, handle: u32) -> Checked<()> {
        let key = if slot == SETVERTEXSHADER { VS } else { PS };
        self.set(key, [slot, NONE, handle, 0, 0])
    }
    pub fn legacy_index(&mut self, base: u32) {
        self.entries[self.at[INDICES]][2] = base;
    }
    pub fn legacy_depth(&mut self, index: u32) {
        self.entries[self.at[TARGETS]][3] = index;
    }
    pub fn finish(&mut self) -> Checked<()> {
        while self.unbind != 0 {
            let stream = self.unbind.trailing_zeros();
            self.unbind &= self.unbind - 1;
            self.push([SETSTREAMSOURCE, NONE, stream, 0, 0])?;
        }
        if self.scene != 0 {
            self.push([self.scene, NONE, 0, 0, 0])?;
        }
        Ok(())
    }
}
