/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a shader writes through views, and a compute shader's run. A buffer is written as words, a
//! texture as a GPU stores it; where nothing is bound what is written goes nowhere.
use crate::device::{Device, Held};
use crate::frame::{Frame, Grid, Numbers};
use crate::objects::{translated, Object, Range};
use crate::passes::COMPUTED;
use crate::said::{lacks, Said};
use crate::shader::{dimension, returned, Options, Structure, Uav};
use crate::table::*;
use crate::wire::Request;
use crate::{dxbc, stages, textures};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

pub const SLOTS_WRITTEN: usize = 64;
/// An initial count that leaves the one there is.
const KEPT: u32 = u32::MAX;
/// The stage of a compute shader, as `Setting::stage` has it.
const COMPUTE: usize = 3;

/// A view a shader writes through.
pub struct Written {
    pub from: u32,
    pub seen: Seen,
    /// What an append view counts by, as first used; and the count a binding gave it, if one that
    /// is not there yet.
    counter: Number,
    count: Option<u32>,
}
pub enum Seen {
    /// The format, the first, how many and the bytes of one, and those words on the GPU.
    Elements([u32; 4], Number),
    Texels(Texels),
}
/// A level of a texture, and some of its layers, or all of a volume's.
pub struct Texels {
    texture: Number,
    format: Format,
    /// The DXGI format the program asked for.
    pub asked: u32,
    pub of: Range,
    /// It in each shape a shader has asked for.
    made: Vec<(ViewDimension, Number)>,
}

/// A slot a shader writes through.
pub struct Writes {
    pub slot: u32,
    /// Whether an append view's count is used.
    pub counts: bool,
    /// Of a texture, the format it is declared in where none is bound: what is written there goes
    /// nowhere, and the rest of what the shader writes does not with it.
    stands: Option<Format>,
    /// Whether atomic operations are made on that texture, which a GPU makes on buffers alone.
    atomic: bool,
}
impl Writes {
    pub fn of(one: &Uav) -> Self {
        let texture = one.structure == Structure::Typed && one.dimension != dimension::BUFFER;
        Self { slot: one.slot, counts: one.counted, atomic: texture && one.words, stands: texture.then_some(match one.returned {
            returned::UINT => Format::R32Uint,
            returned::SINT => Format::R32Sint,
            _ => Format::R32Float,
        }) }
    }
}

/// Whether a GPU stores texels of a format, or is asked nothing of it.
pub fn stored(format: Format) -> bool {
    use Format::*;
    matches!(format, R32Float | R32Uint | R32Sint | Rg32Float | Rg32Uint | Rg32Sint | Rgba32Float
        | Rgba32Uint | Rgba32Sint | Rgba16Float | Rgba16Uint | Rgba16Sint | Rgba8Unorm
        | Rgba8Snorm | Rgba8Uint | Rgba8Sint)
}

impl Written {
    /// What the GPU has of it alone.
    pub fn leave(self, frame: &mut Frame) {
        match self.seen {
            Seen::Elements(_, told) if told != NONE => frame.leave(Kind::Buffer, told),
            Seen::Texels(texels) => {
                texels.made.into_iter().for_each(|one| frame.leave(Kind::View, one.1));
            }
            _ => (),
        }
        if self.counter != NONE {
            frame.leave(Kind::Buffer, self.counter);
        }
    }
    /// Where it counts, with the count a binding gave it there.
    fn counted(&mut self, frame: &mut Frame) -> Number {
        if self.counter == NONE {
            self.counter = frame.buffer(COUNTER);
            self.count.get_or_insert(0);
        }
        if let Some(count) = self.count.take() {
            frame.write_after(self.counter, 0, &count.to_le_bytes());
        }
        self.counter
    }
}
/// The bytes of a counter's buffer, the least that any has.
const COUNTER: u32 = 256;

fn written(number: u32, objects: &mut [Held]) -> Option<&mut Written> {
    match &mut objects[number as usize].object {
        Object::Written(one) => Some(one),
        _ => None,
    }
}
/// The texture a view has, in the shape and the format the shader declares.
pub fn texels(number: u32, shape: ViewDimension, format: Format, objects: &mut [Held],
    numbers: &mut Numbers, said: &mut Said) -> Option<Number>
{
    let one = written(number, objects)?;
    let texels = match &mut one.seen {
        Seen::Texels(texels) if texels.format == format
            && texels.of.volume == (shape == ViewDimension::Three) => texels,
        _ => {
            said.diverge("a texture a shader writes in a format WebGPU does not store, or views in \
                another, is written into nothing");
            return None;
        }
    };
    if let Some(one) = texels.made.iter().find(|one| one.0 == shape) {
        return Some(one.1);
    }
    let layers = if shape == ViewDimension::Two { (texels.of.layers.0, 1) } else { texels.of.layers };
    let view = numbers.make(Kind::View, &Words::view(&View { texture: texels.texture, format, shape,
        levels: texels.of.levels, layers, aspect: Aspect::All }));
    texels.made.push((shape, view));
    Some(view)
}
/// The buffer a view is of.
pub fn bytes(number: u32, objects: &mut [Held], said: &mut Said) -> Option<Number> {
    let one = written(number, objects)?;
    if let Seen::Texels(_) = one.seen {
        said.diverge("a texture bound where the shader writes a buffer is written into nothing");
        return None;
    }
    match &objects[one.from as usize].object {
        Object::Buffer(buffer) if buffer.gpu != NONE => Some(buffer.gpu),
        _ => None,
    }
}
/// What a view says of its elements.
pub fn told(number: u32, objects: &mut [Held], frame: &mut Frame) -> Option<Number> {
    let Seen::Elements(elements, told) = &mut written(number, objects)?.seen else { return None };
    if *told == NONE {
        *told = frame.told(elements);
    }
    Some(*told)
}
pub fn counter(number: u32, objects: &mut [Held]) -> Option<Number> {
    written(number, objects).map(|one| one.counter)
}

impl Device {
    pub fn read_written(&mut self, request: &mut Request) -> Option<Object> {
        let [of, is_texture, format, first, second, third] = request.some();
        let (from, seen) = if is_texture == 0 {
            let Object::Buffer(_) = self.objects.get(of as usize)?.object else { return None };
            (of, Seen::Elements([format, first, second, third], NONE))
        } else {
            let number = self.seen_as(of, format).unwrap_or(of);
            let Object::Image(image) = &mut self.objects.get_mut(number as usize)?.object else {
                return None;
            };
            image.kin.settled = true;
            let asked = format;
            let (format, _) = textures::seen(image, format, &self.can);
            let layers = if image.volume { (0, 1) } else { (second, third) };
            (number, Seen::Texels(Texels { texture: image.gpu, format, asked, made: Vec::new(),
                of: Range { texture: image.serial, memory: image.kin.memory, volume: image.volume,
                    levels: (first, 1), layers } }))
        };
        Some(Object::Written(Written { from, seen, counter: NONE, count: None }))
    }

    /// What a stage writes through from a slot on, and the count each append view goes on from.
    pub fn set_written(&mut self, stage: usize, first: usize, numbers: &[u32], counts: &[u32]) {
        let slots = self.now.stage(stage).writes.get_mut(first..first + numbers.len());
        let Some(slots) = slots else { return };
        slots.copy_from_slice(numbers);
        for (&number, &count) in numbers.iter().zip(counts).filter(|one| *one.1 != KEPT) {
            if let Some(one) = written(number, &mut self.objects) {
                one.count = Some(count);
            }
        }
        for slot in 0..128 {
            let view = self.now.stage(stage).views[slot];
            if view != 0 && self.is_written(stage, view) {
                self.now.stage(stage).views[slot] = 0;
                self.said.diverge("a shader resource bound to be written through is unbound from \
                    the shader stages, as the runtime does");
            }
        }
    }
    /// Whether what a view reads is written by the same stage.
    pub fn is_written(&mut self, stage: usize, view: u32) -> bool {
        let Self { now, objects, .. } = self;
        let all = &now.stage(stage).writes;
        let of = |number: u32| match &objects[number as usize].object {
            Object::Written(one) => Some(one),
            _ => None,
        };
        match &objects[view as usize].object {
            Object::View(view) => all.iter().filter_map(|&one| of(one)).any(|one| {
                matches!(&one.seen, Seen::Texels(texels) if texels.of.meets(&view.of))
            }),
            Object::BufferView(view) => all.iter().filter_map(|&one| of(one)).any(|one| {
                one.from == view.buffer
            }),
            _ => false,
        }
    }

    /// What a shader of a stage writes has its turn: the clears that wait on it are made, and its
    /// counts are where it goes on from.
    fn ready_written(&mut self, stage: usize) {
        let program = self.now.stage(stage).program;
        for at in 0.. {
            let Object::Program(program) = &self.objects[program as usize].object else { return };
            let Some(&Writes { slot, counts, .. }) = program.writes.get(at) else { return };
            let number = self.now.stage(stage).writes.get(slot as usize).copied().unwrap_or(0);
            let Some(one) = written(number, &mut self.objects) else { continue };
            if counts {
                one.counted(&mut self.frame);
            }
            let from = one.from;
            if let Seen::Texels(Texels { of, .. }) = &one.seen {
                let of = *of;
                self.reach(from, &of, true, false);
                self.frame.settle(of.texture, &mut self.said);
                self.touch(from);
            } else {
                self.write(from);
            }
        }
    }

    /// The count of an append view into a buffer.
    pub fn copy_count(&mut self, to: u32, offset: u32, view: u32) {
        let Some(one) = written(view, &mut self.objects) else { return };
        let counter = one.counted(&mut self.frame);
        self.copy_word(counter, to, offset);
    }

    /// The compute shader bound, over a grid of groups.
    pub fn dispatch(&mut self, grid: Grid) {
        let Object::Program(_) = &self.objects[self.now.compute.program as usize].object else {
            return;
        };
        let key = self.compute_pass();
        if let Err(why) = &self.passes[&key] {
            let why = format!("a dispatch was skipped: {why}");
            self.said.lose(&why);
            return;
        }
        self.ready_textures(&[COMPUTE]);
        self.ready_written(COMPUTE);
        self.run_bound(&key, COMPUTE, grid);
    }
    /// The pass of it, by the formats it writes textures in.
    fn compute_pass(&mut self) -> Vec<u32> {
        let number = self.now.compute.program;
        let mut key: Vec<u32> = [COMPUTED, self.serial(number)].into();
        let Object::Program(program) = &self.objects[number as usize].object else { return key };
        let writes = &self.now.compute.writes;
        let mut formats = Vec::new();
        for &Writes { slot, stands, atomic, .. } in &program.writes {
            let Some(stands) = stands else { continue };
            if atomic {
                lacks("atomic operations on a texture");
            }
            let view = writes.get(slot as usize).copied().unwrap_or(0);
            let format = match &self.objects[view as usize].object {
                Object::Written(Written { seen: Seen::Texels(texels), .. }) => texels.format,
                _ => stands,
            };
            if !stored(format) {
                lacks(&format!("a texture written through a view, kept in {}",
                    Format::NAMES[format as usize]));
            }
            key.extend([slot, format as u32]);
            formats.push((slot, Format::NAMES[format as usize]));
        }
        if !self.passes.contains_key(&key) {
            let made = self.link_compute(number, formats);
            self.passes.insert(key.clone(), made);
        }
        key
    }
    fn link_compute(&mut self, number: u32, formats: Vec<(u32, &'static str)>)
        -> Result<crate::passes::Pass, String>
    {
        let damaged = || String::from("a shader whose program is damaged");
        let Object::Program(program) = &self.objects[number as usize].object else {
            return Err(damaged());
        };
        let bytes = program.bytes.clone();
        let container = dxbc::read(&bytes).ok_or_else(damaged)?;
        let shader = translated(&container, &Options { formats, ..Options::default() })
            .ok_or_else(damaged)?;
        self.of_shader(stages::compute(&shader), &[], Vec::new())
    }
}
