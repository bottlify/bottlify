/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What the GPU works out of one texture into another by drawing: a level out of the one above it,
//! the samples of a pixel made one, and the texels of a format a GPU does not copy as another's.
use crate::bindings::Groups;
use crate::frame::Frame;
use crate::making::Pipelines;
use crate::objects::{Range, Target};
use crate::said::Said;
use crate::table::{self, *};
use crate::textures::{stand_in, Image};
use alloc::collections::BTreeMap;

const FRAGMENT: u32 = 2;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Way {
    Mip,
    /// The same of what no sampler filters.
    MipOfTexels,
    MipOfVolume,
    Resolve,
    Copy,
}
impl Way {
    fn text(self) -> &'static str {
        // Without the last end of line, as the JavaScript joins them.
        match self {
            Way::Mip => include_str!("helpers/blitMip.wgsl"),
            Way::MipOfTexels => include_str!("helpers/blitMipTexels.wgsl"),
            Way::MipOfVolume => include_str!("helpers/blitMipVolume.wgsl"),
            Way::Resolve => include_str!("helpers/blitResolve.wgsl"),
            Way::Copy => include_str!("helpers/blitCopy.wgsl"),
        }.trim_end()
    }
}

/// One level and layer of a texture, or a level of a volume whole, as a format.
#[derive(Clone, Copy)]
pub struct Level {
    pub level: u32,
    pub layer: u32,
    pub format: Format,
    pub aspect: Aspect,
}

#[derive(Default)]
pub struct Blits {
    pipelines: BTreeMap<(Way, u32), Number>,
    layouts: BTreeMap<Way, Number>,
    /// Images of a level, by the texture, the level, the layer, the format and the aspect.
    levels: BTreeMap<[u32; 5], Number>,
    sampler: Number,
}

impl Blits {
    pub fn level(&mut self, image: &Image, of: Level, frame: &mut Frame) -> Number {
        let key = [image.serial, of.level, of.layer, of.format as u32,
            of.aspect as u32];
        *self.levels.entry(key).or_insert_with(|| {
            frame.numbers.make(Kind::View, &Words::view(&table::View {
                texture: image.gpu,
                format: of.format,
                shape: if image.volume { ViewDimension::Three } else { ViewDimension::Two },
                levels: (of.level, 1),
                layers: (of.layer, 1),
                aspect: of.aspect,
            }))
        })
    }
    /// A texture is gone, and its images with it.
    pub fn forget(&mut self, serial: u32, frame: &mut Frame) {
        self.levels.retain(|key, &mut view| {
            let kept = key[0] != serial;
            if !kept {
                frame.leave(Kind::View, view);
            }
            kept
        });
    }

    fn layout(&mut self, way: Way, groups: &mut Groups, frame: &mut Frame) -> Number {
        *self.layouts.entry(way).or_insert_with(|| {
            let texture = |of, shape, samples| LayoutEntry { binding: 0, visibility: FRAGMENT,
                kind: Binding::Texture(of, shape, samples) };
            let sampler = LayoutEntry { binding: 1, visibility: FRAGMENT,
                kind: Binding::Sampler(SamplerBinding::Filtering) };
            let words = match way {
                Way::Mip => Words::layout(&[texture(Sampled::Float, ViewDimension::Two, false),
                    sampler]),
                Way::MipOfVolume => Words::layout(&[texture(Sampled::Float, ViewDimension::Three,
                    false), sampler]),
                Way::Resolve | Way::Copy | Way::MipOfTexels => Words::layout(&[texture(Sampled::Unfilterable,
                    ViewDimension::Two, way == Way::Resolve)]),
            };
            groups.layout(words, &mut frame.numbers)
        })
    }

    fn pipeline(&mut self, way: Way, format: Format, layout: Number, pipelines: &mut Pipelines,
        frame: &mut Frame) -> Number
    {
        *self.pipelines.entry((way, format as u32)).or_insert_with(|| {
            let module = frame.numbers.make(Kind::Shader, &Words::shader(way.text()));
            let number = pipelines.ask(Kind::Pipeline, &Words::pipeline(&Pipeline {
                layouts: &[layout],
                vertex: module,
                fragment: module,
                streams: &[],
                targets: &[Some(table::Target { format, mask: 15, blend: None })],
                topology: Topology::Triangles,
                strip: IndexFormat::None,
                cull: Cull::None,
                counter_clockwise: false,
                unclipped: false,
                depth: None,
                samples: 1,
                sample_mask: u32::MAX,
                alpha_to_coverage: false,
            }), frame);
            frame.numbers.let_go(Kind::Shader, module);
            number
        })
    }

    /// The same into one a GPU may not draw into, being only read by shaders: into a texture beside
    /// it, kept in `beside` by its serial, and from there copied.
    pub fn draw_apart(&mut self, way: Way, from: (&Image, Level), to: (&Image, Level),
        beside: &mut BTreeMap<u32, Image>,
        (pipelines, groups, frame): (&mut Pipelines, &mut Groups, &mut Frame), said: &mut Said)
    {
        let (image, at) = to;
        if image.drawn {
            return self.draw(way, from, to, (pipelines, groups, frame), said);
        }
        let other = &*beside.entry(image.serial)
            .or_insert_with(|| stand_in(image, image.kept.format, &mut frame.numbers));
        self.draw(way, from, (other, Level { level: 0, layer: 0, ..at }),
            (pipelines, groups, frame), said);
        let place = |texture, level, z| Place { texture, level, x: 0, y: 0, z, aspect: Aspect::All };
        frame.copy_image(&place(other.gpu, 0, 0), &place(image.gpu, at.level, at.layer),
            [image.side(at.level, 0), image.side(at.level, 1), 1]);
    }

    /// The first drawn into the second, whole: into each slice of a volume's level.
    pub fn draw(&mut self, way: Way, from: (&Image, Level), to: (&Image, Level),
        (pipelines, groups, frame): (&mut Pipelines, &mut Groups, &mut Frame), said: &mut Said)
    {
        let layout = self.layout(way, groups, frame);
        let pipeline = self.pipeline(way, to.1.format, layout, pipelines, frame);
        let source = self.level(from.0, from.1, frame);
        let image = self.level(to.0, to.1, frame);
        if self.sampler == NONE {
            self.sampler = frame.numbers.make(Kind::Sampler, &Words::sampler(&Sampler {
                address: [Address::Clamp; 3],
                magnify: Filter::Linear,
                minify: Filter::Linear,
                between: Filter::Nearest,
                least: 0.0,
                most: 32.0,
                compare: Compare::None,
                anisotropy: 1,
            }));
        }
        let bound: &[(u32, Bound)] = &[(0, Bound::Object(source)),
            (1, Bound::Object(self.sampler))];
        let bound = if matches!(way, Way::Resolve | Way::Copy | Way::MipOfTexels) { &bound[..1] } else { bound };
        let group = groups.group(Words::group(layout, bound), frame);
        let side = |at: usize| (to.0.size[at] >> to.1.level).max(1);
        for slice in 0..if to.0.volume { side(2) } else { 1 } {
            let target = Target { image, from: 0, format: to.1.format, width: side(0),
                height: side(1), samples: 1, mask: 15, read_only: 0,
                slice: to.0.volume.then_some(slice),
                of: Range { texture: to.0.serial, memory: to.0.serial, volume: to.0.volume, levels: (to.1.level, 1),
                    layers: (if to.0.volume { slice } else { to.1.layer }, 1) } };
            // A pass of its own: one going on has a viewport that is not this one's.
            frame.close();
            frame.pass(&[Some(target)], None, NONE, said);
            frame.pipeline(pipeline);
            frame.group(0, group, &[]);
            frame.draw(pipeline, |commands| commands.draw(3, 1, 0, slice));
            frame.close();
        }
    }
}
