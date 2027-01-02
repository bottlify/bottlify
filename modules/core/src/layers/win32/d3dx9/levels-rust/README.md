# The loops of D3DX's conversions

What [`levels.js`](../levels.js) hands a level's texels to: read into planes of four floats, made
another size along one side, and written back, for every colour format of Direct3D 9. Which filter
takes what, and in which order, is [`resample.js`](../resample.js)'s and
[`convert-level.js`](../convert-level.js)'s. The JavaScript before it is in `../reference`, and
`levels.itest.js` compares the two byte for byte.

`node modules/core/scripts/build-rust-bytes.mjs --changed` builds it (the part `levels`).

## Still in JavaScript

These run over the same planes and are to move here too, their JavaScript then going to
`../reference`:

- the colour key (`cutTexels`, `cutColor`) and the palette (`lookedUp`), in `convert-level.js`;
- the pairs of texels, `UYVY` and its like, in `pair-floats.js`;
- alpha multiplied in and divided out (DXT2, DXT4), and the sRGB curve (`convertGamma`).
