/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Persist D3D fixed-function device state separately from the compact draw ABI.
// Only a run touching these structures needs to stage a second copy.
use super::{Checked, FULL, IDENTITY};
use core::ptr::{addr_of, addr_of_mut};

// Globals has eight coordinate descriptors, then eight texture matrices.
pub const MATRICES: usize = 128 + 8 * 4;
pub const COMBINERS: usize = MATRICES + 8 * 16;
pub const LIGHTS: usize = COMBINERS + 8 * 4;
pub const CLIP_WORDS: usize = 6 * 4;
// What a blended vertex is made by, before the world matrices it is made of.
pub const BLEND_WORDS: usize = 4;
pub const MOST_WORLDS: usize = 256;
const ONE: u32 = 1f32.to_bits();
const MATERIAL: [u32; 17] = [
    ONE, ONE, ONE, ONE, ONE, ONE, ONE, ONE, 0, 0, 0, 0, 0, 0, 0, 0, 0,
];
// D3DLIGHT9, followed by GetLightEnable's 128 or zero.
const LIGHT: [u32; 27] = [
    3, ONE, ONE, ONE, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ONE, 0, 0, 0, 0, 0, 0, 0, 0,
];

/// Lights, and matrices, a program may name at once.
const MOST: usize = 2048;

struct File<const N: usize> {
    ids: [u32; MOST],
    data: [[u32; N]; MOST],
    count: usize,
}
impl<const N: usize> File<N> {
    const EMPTY: Self = Self {
        ids: [0; MOST],
        data: [[0; N]; MOST],
        count: 0,
    };
    fn index(&self, id: u32) -> Option<usize> {
        self.ids[..self.count].iter().position(|&i| i == id)
    }
    fn place(&mut self, id: u32, initial: [u32; N]) -> Checked<&mut [u32; N]> {
        let at = if let Some(index) = self.index(id) {
            index
        } else {
            let i = self.count;
            *self.ids.get_mut(i).ok_or(FULL)? = id;
            self.data[i] = initial;
            self.count += 1;
            i
        };
        Ok(&mut self.data[at])
    }
    fn stage(&mut self, src: &Self) {
        self.count = src.count;
        self.ids[..src.count].copy_from_slice(&src.ids[..src.count]);
        self.data[..src.count].copy_from_slice(&src.data[..src.count]);
    }
}
pub struct Fixed {
    matrices: File<16>,
    lights: File<27>,
    planes: [[u32; 4]; 6],
    material: [u32; 17],
}
impl Fixed {
    const EMPTY: Self = Self {
        matrices: File::EMPTY,
        lights: File::EMPTY,
        planes: [[0; 4]; 6],
        // A number here would have all of it written out in the module's file: `reset` sets it.
        material: [0; 17],
    };
    pub fn matrix(&mut self, kind: u32, words: &[u32], compose: bool) -> Checked<&[u32; 16]> {
        let current = self.matrices.place(kind, IDENTITY.map(f32::to_bits))?;
        if compose {
            // D3D multiplies the supplied matrix on the left. Read the staged
            // value so earlier updates in this run participate in the product.
            let supplied = core::array::from_fn(|i| f32::from_bits(words[i]));
            *current = super::multiply(supplied, current.map(f32::from_bits)).map(f32::to_bits);
        } else {
            current.copy_from_slice(words);
        }
        Ok(current)
    }
    pub fn plane(&mut self, index: u32, words: &[u32]) {
        self.planes[index.min(5) as usize].copy_from_slice(words)
    }
    pub fn material(&mut self, words: &[u32]) {
        self.material.copy_from_slice(words)
    }
    pub fn light(&mut self, index: u32) -> Checked<&mut [u32; 27]> {
        self.lights.place(index, LIGHT)
    }
}
static mut TABLES: [Fixed; 2] = [Fixed::EMPTY, Fixed::EMPTY];
static mut LIVE: usize = 0;

// D3D supplies a row-major view matrix. The viewer at infinity is the
// inverse rotation of camera -Z. A local viewer uses the inverse translation.
fn eye(view: super::Matrix, local: bool) -> [u32; 3] {
    let v = view.map(f64::from);
    let [a, b, c, _, d, e, f, _, g, h, i, _, x, y, z, _] = v;
    let inverse = [
        [e * i - f * h, c * h - b * i, b * f - c * e],
        [f * g - d * i, a * i - c * g, c * d - a * f],
        [d * h - e * g, b * g - a * h, a * e - b * d],
    ];
    let det = a * inverse[0][0] + b * inverse[1][0] + c * inverse[2][0];
    if det == 0. {
        return [0, 0, if local { 0 } else { (-1f32).to_bits() }];
    }
    let raw = if local {
        core::array::from_fn(|k| {
            -(x * (inverse[0][k] / det) + y * (inverse[1][k] / det) + z * (inverse[2][k] / det))
        })
    } else {
        let v = inverse[2].map(|n| n / det);
        use core::arch::wasm32::{f64x2_extract_lane, f64x2_splat, f64x2_sqrt};
        let square = v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
        let len = f64x2_extract_lane::<0>(f64x2_sqrt(f64x2_splat(square)));
        v.map(|n| -n / len)
    };
    raw.map(|n| if n == 0. { 0 } else { (n as f32).to_bits() })
}

#[derive(Default)]
pub struct Edit(bool);
impl Edit {
    pub fn begin(&mut self) -> &mut Fixed {
        unsafe {
            let [a, b] = &mut *addr_of_mut!(TABLES);
            let (src, dst) = if LIVE == 0 { (a, b) } else { (b, a) };
            if !self.0 {
                dst.matrices.stage(&src.matrices);
                dst.lights.stage(&src.lights);
                dst.planes = src.planes;
                dst.material = src.material;
                self.0 = true;
            }
            dst
        }
    }
    fn current(&self) -> &Fixed {
        unsafe { &(*addr_of!(TABLES))[LIVE ^ self.0 as usize] }
    }
    // A programmable vertex shader clips its output before the half-pixel
    // adjustment. Fixed vertices instead need the D3D world-space equations
    // pulled back to object space, as in clipPlanesOf in d3d8/render.js.
    pub fn clip_planes(&self, dst: &mut [u32], mask: u32, world: Option<super::Matrix>) {
        for (i, plane) in self.current().planes.iter().enumerate() {
            let row = &mut dst[4 * i..4 * i + 4];
            if mask & (1 << i) == 0 {
                row.fill(0);
            } else if let Some(matrix) = world {
                let [a, b, c, d] = plane.map(|n| f32::from_bits(n) as f64);
                for (value, m) in row.iter_mut().zip(matrix.chunks_exact(4)) {
                    let v = m[0] as f64 * a + m[1] as f64 * b + m[2] as f64 * c + m[3] as f64 * d;
                    *value = (v as f32).to_bits();
                }
            } else {
                row.copy_from_slice(plane);
            }
        }
    }
    // Where the last world matrix a program set is among them.
    pub fn last_world(&self) -> usize {
        let file = &self.current().matrices;
        file.ids[..file.count].iter().filter_map(|id| id.checked_sub(256))
            .filter(|&i| i < MOST_WORLDS as u32).max().unwrap_or(0) as usize
    }
    pub fn worlds(&self, dst: &mut [u32]) {
        for row in dst.chunks_exact_mut(16) {
            row.copy_from_slice(&IDENTITY.map(f32::to_bits));
        }
        let file = &self.current().matrices;
        for (id, matrix) in file.ids[..file.count].iter().zip(&file.data) {
            let row = id.checked_sub(256).and_then(|i| dst.chunks_exact_mut(16).nth(i as usize));
            if let Some(row) = row {
                row.copy_from_slice(matrix);
            }
        }
    }
    pub fn texture_matrix(&self, stage: usize) -> [u32; 16] {
        let file = &self.current().matrices;
        file.index(16 + stage as u32)
            .map_or(IDENTITY.map(f32::to_bits), |i| file.data[i])
    }
    pub fn enabled(&self, list: &mut [usize; 32]) -> Checked<usize> {
        let lights = &self.current().lights;
        let mut count = 0;
        for i in 0..lights.count {
            if lights.data[i][26] != 0 {
                *list.get_mut(count).ok_or(FULL)? = i;
                count += 1;
            }
        }
        list[..count].sort_unstable_by_key(|&i| lights.ids[i]);
        Ok(count)
    }
    // Append only the enabled light rows. The binding is sized for the
    // maximum, but disabled lights never consume upload bandwidth.
    pub fn lighting(
        &self,
        dst: &mut [u32],
        ids: &[usize],
        world: super::Matrix,
        view: super::Matrix,
        state: &[u32],
        fvf: u32,
    ) {
        use super::{
            AMBIENT, AMBIENTMATERIALSOURCE, COLORVERTEX, DIFFUSEMATERIALSOURCE,
            EMISSIVEMATERIALSOURCE, LOCALVIEWER, NORMALIZENORMALS, SPECULARENABLE,
            SPECULARMATERIALSOURCE,
        };
        let fixed = self.current();
        let source = |rs: u32| match state[rs as usize] {
            1 if fvf & 64 != 0 && state[COLORVERTEX as usize] != 0 => 1u32,
            2 if fvf & 128 != 0 && state[COLORVERTEX as usize] != 0 => 2u32,
            _ => 0u32,
        };
        let local = state[LOCALVIEWER as usize] != 0;
        // Two selectors for each material term. Absent vertex inputs use the
        // material even when the render state asks for COLOR1 or COLOR2.
        dst[23] = 1
            | (ids.len() as u32) << 8
            | ((state[NORMALIZENORMALS as usize] != 0) as u32) << 4
            | source(DIFFUSEMATERIALSOURCE) << 14
            | source(AMBIENTMATERIALSOURCE) << 16
            | source(EMISSIVEMATERIALSOURCE) << 18
            | source(SPECULARMATERIALSOURCE) << 20;
        // Bits 1 and 2 distinguish the constant eye vector and highlights.
        if state[SPECULARENABLE as usize] != 0 {
            dst[23] |= 2 | ((local as u32) << 2);
            dst[120..124].copy_from_slice(&fixed.material[8..12]);
            dst[124..127].copy_from_slice(&eye(view, local));
            dst[127] = fixed.material[16];
        }
        dst[24..32].copy_from_slice(&fixed.material[..8]);
        dst[32..36].copy_from_slice(&fixed.material[12..16]);
        let ambient = state[AMBIENT as usize];
        dst[36..40].copy_from_slice(
            &[16, 8, 0, 24].map(|shift| (((ambient >> shift) & 255u32) as f32 / 255.0).to_bits()),
        );
        dst[40..56].copy_from_slice(&world.map(f32::to_bits));
        // When clipping is enabled the six planes precede the light tail.
        let first = dst.len() - ids.len() * 28;
        for (row, &i) in dst[first..].chunks_exact_mut(28).zip(ids) {
            let l = &fixed.lights.data[i];
            row[..15].copy_from_slice(&l[1..16]);
            row[15] = l[19];
            row[16..19].copy_from_slice(&l[16..19]);
            row[19] = (l[0] as f32).to_bits();
            row[20..23].copy_from_slice(&l[21..24]);
            row[23] = 0;
            row[24..26].copy_from_slice(&l[24..26]);
            row[26] = l[20];
            row[27] = 0;
        }
    }
    pub unsafe fn commit(self) {
        if self.0 {
            LIVE ^= 1;
        }
    }
}
pub unsafe fn reset() {
    let current = &mut (*addr_of_mut!(TABLES))[LIVE];
    current.lights.count = 0;
    current.matrices.count = 0;
    current.planes = [[0; 4]; 6];
    current.material = MATERIAL;
}

#[no_mangle]
pub unsafe extern "C" fn fixed_words(kind: u32, index: u32) -> *const u32 {
    read(&(*addr_of!(TABLES))[LIVE], kind, index)
}
impl Edit {
    pub fn words(&self, kind: u32, index: u32) -> *const u32 {
        read(self.current(), kind, index)
    }
}
fn read(t: &Fixed, kind: u32, index: u32) -> *const u32 {
    match kind {
        0 => t
            .matrices
            .index(index)
            .map_or(IDENTITY.as_ptr().cast(), |i| t.matrices.data[i].as_ptr()),
        1 => t.planes[index.min(5) as usize].as_ptr(),
        2 => t.material.as_ptr(),
        3 => t
            .lights
            .index(index)
            .map_or(core::ptr::null(), |i| t.lights.data[i].as_ptr()),
        _ => core::ptr::null(),
    }
}

// A typed state block captures the fixed states that exist at creation.
#[no_mangle]
pub unsafe extern "C" fn fixed_keys(lights: u32) -> *const u32 {
    let t = &(*addr_of!(TABLES))[LIVE];
    if lights == 0 {
        t.matrices.ids.as_ptr()
    } else {
        t.lights.ids.as_ptr()
    }
}
#[no_mangle]
pub unsafe extern "C" fn fixed_count(lights: u32) -> usize {
    let t = &(*addr_of!(TABLES))[LIVE];
    if lights == 0 {
        t.matrices.count
    } else {
        t.lights.count
    }
}
