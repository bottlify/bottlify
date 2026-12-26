/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { Mark } from '../internal/mark.js';

/**
 * What of a Direct3D 8 or 9 device's state changed, by the kinds a draw is prepared from: a
 * setter raises its kind where the value differs, and the renderer keeps what it made of some
 * kinds with their numbers. A mark only grows, so a sum of some is one number that stands for
 * all of them. What shapes no preparation raises none: the indices, a buffer bound
 * at its stream's stride, the world transform, which a draw reads afresh.
 */
export class DrawMarks {
    /** The render states, and the stages' and samplers'. */
    states = new Mark();
    /** Which textures are bound. */
    textures = new Mark();
    /** The two shaders, and the declaration or format. */
    shaders = new Mark();
    /** The strides the streams are read at, and how often each steps. */
    streams = new Mark();
    /** The colour targets and the depth's. */
    targets = new Mark();
    viewport = new Mark();
    scissor = new Mark();
    /** The lights, the material, the clip planes, and the transforms but the world's. */
    fixed = new Mark();

    /** A reset, or a state block applied: any of them may be another. */
    raiseAll(){
        this.states.raise();
        this.textures.raise();
        this.shaders.raise();
        this.streams.raise();
        this.targets.raise();
        this.viewport.raise();
        this.scissor.raise();
        this.fixed.raise();
    }

    /** What a draw through shaders is made of, but for its constants and its geometry. */
    get programmed(){
        return this.states.version + this.targets.version + this.textures.version
            + this.shaders.version + this.streams.version + this.fixed.version | 0;
    }

    /** What the shaders sample by. */
    get sampled(){
        return this.states.version + this.textures.version + this.shaders.version | 0;
    }

    /** What a vertex shader's own registers are made of, beside the constants. */
    get placed(){
        return this.states.version + this.viewport.version + this.fixed.version | 0;
    }

    /** All a preparation's key names but the textures and the shaders. */
    get stated(){
        return this.states.version + this.targets.version + this.streams.version
            + this.viewport.version + this.fixed.version | 0;
    }

    /** All of them: what a frame is made ready by for a draw. */
    get settled(){
        return this.all + this.scissor.version | 0;
    }

    /** All but the scissor: what a draw of the fixed function is made of. */
    get all(){
        return this.stated + this.textures.version + this.shaders.version | 0;
    }
}
