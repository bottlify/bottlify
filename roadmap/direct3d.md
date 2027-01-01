# Direct3D 11 and 12

Status, 2026-11-07. What ships and its limits are in [`docs/core/limits.md`](../docs/core/limits.md).

Today: DirectDraw and Direct3D 7 to 11 on WebGPU, recorded in the process and played in the
graphics worker; DXGI 1.0 to 1.6; shader models 4 and 5 to WGSL, geometry shaders, stream output
and tessellation as compute passes. Direct3D 11 makes devices at feature levels 11.0, 10.1 and
10.0.

- **Left in Direct3D 11:** video (`D3D11_CREATE_DEVICE_VIDEO_SUPPORT`, ID3D11VideoDevice: decision
  A80), feature level 11.1 and the 9.x levels. The immediate context's setters, draws, clears,
  buffer maps and small buffer updates run in the guest at 32 and 64 bits (`d3d10-inguest.js`);
  still a trap each: the getters, queries, textures' maps and updates, the hull, domain and
  compute stages, indirect draws, copies, and every call of a deferred context.
- **In Rust** (`graphics/d3d10-core`), under `graphics.rust` and not by default, in this order: the
  shaders, Shader Model 4 and 5 to WGSL with every linked stage, and a draw's pipeline from its
  states (both stand, 2027-01-01; no game was run on them yet); ordinary drawing, with its bindings,
  pipeline keys and passes (stands by itself, 2027-01-01, gated against the JavaScript and by a
  triangle in a browser; programs run on it whole by `'direct3d10'`, no game yet, and `d3d10-core/README.md` has what it
  cannot do);
  resources, with addresses of 64 bits; the passes of geometry, tessellation and compute. What draws until then is `d3d10/render.js`.
- **Direct3D 12:** after 11. No code.
