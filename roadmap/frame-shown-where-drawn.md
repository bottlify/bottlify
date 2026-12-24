# The frame is shown where it is drawn

Status: steps 1 and 2 done; step 3 written, not landed; 4 and 5 a plan. 2026-12-24. **Tried** marks what was tried in Chromium 159 (headless, Linux,
SwiftShader, with a control that shows a canvas at all); **read** what was read in the code and not
run. Nothing here was measured on a real GPU, or in Safari or Firefox.

## Why

The graphics worker draws a frame, makes a picture of it and hands it to the engine's thread, which
copies it onto its own device and then onto the canvas. On a machine with a real GPU that one copy
(`copyExternalImageToTexture`, `remote/connect.js` `framePresenter`) took 8.35 ms of a Doom 3 frame
in play and 6.5 ms in its film (a machine with an NVIDIA L4; its conditions are with its card), on
the thread that runs the program.

## The shape

The presenter (`webgpu/internal/presenter.js`) is already two halves in one file:

- **The half beside a process** reads the process's own surfaces and decides when: `present`, the
  burst and its pacing, `claims`, `convert`. A process in a worker of its own runs only this half
  today and sends its pictures on (`options.display`).
- **The screen** is the run's: each process's newest picture, windows laid over it, the composition,
  gamma, the canvas.

Every process has the first half, the first process too. The screen is made once, on the thread that
holds the canvas: the graphics thread, or the engine's where there is no worker. One presenter; the
thread is its only modifier.

## What the screen reads (read)

| Input | Today | Then |
| --- | --- | --- |
| Frames of played devices | copied, made a bitmap, posted, copied in | handed over on the same thread and device |
| A process's own surface (desktop, DirectDraw primary, film) | `module.js` `presentPrimary`, `composePrimary`, `presentDesktop`; converted at the flush | first converted bytes held in the run, as a child's are now; later lent where it lies |
| A surface whose picture is on the GPU (Direct3D 7) | the claim's owner is called | the same: the owner sends its Present to the worker |
| Windows over a GPU's picture | `veilOver`, `overlay` | the same as a message: the desktop as a surface, and rectangles |
| The run's windows and the foreground | a call into the window manager; only the foreground's number is in shared words | a table in the run's memory, written as the manager changes, read at each show |
| Gamma | `setGammaRamp` by owner | a message; the engine keeps a copy for `GetDeviceGammaRamp` |
| A process ended | `forget` | a message |

The cursor is not the screen's: the page draws it. `gdi/screen.js` stays beside the process and
composes its windows in the program's own memory, so what a program may read back stays there.

## The canvas

- Page to engine to graphics worker works if the engine never asked the canvas for a context; after
  that it cannot be sent on (tried). Today `host/serve.js` takes the context before the worker opens.
  So the worker opens and answers with a device first, then the canvas is sent; if it refuses, the
  engine takes the context, as today.
- The worker cannot send a canvas back once it has a context, nor can the page transfer it again
  (tried). `docs/core/api.md` promises a second program in the same canvas. So **the graphics worker
  lives as long as the canvas**, as the engine's worker does, and joins run after run.
- Another device made in the same worker takes over the same canvas (tried): a lost device need not
  end the picture. A worker that dies takes the canvas with it: the run ends and says why.
- **Size.** The screen sets the canvas's width and height just before it draws the first picture of
  the new size, in one task, as the engine does now. The page then goes from the old picture to the
  new one at once; and even with the size set 900 ms before the picture, the page kept the old
  picture in its old size until the new one came (tried). The page's `frame` event, which scales the
  pointer, is still sent when the size changes.

## When a picture is seen

- A picture is seen only once the worker's task ends (tried); a worker asleep in `Atomics.wait` after
  a present hides it. So a present owes a turn.
- **The copy onto the canvas is made once a turn, from the newest picture.** In one task the canvas
  has one texture, and of three pictures drawn there only the last is seen (tried). A present makes
  its picture the process's kept one and asks once for a microtask, which copies as the task ends.
- **A frame is not held for the next one's commands (read).** `Present` publishes its batch at once
  (`remote/channel.js`, `WAIT.PACED`), so nothing of the next frame is in it. The worker takes one
  batch a task: it waits a turn if more are held, and otherwise for its bell on the event loop. A
  long run of draws is a batch of its own, begun after that turn. A frame whose pipelines are still
  being built is presented by a promise later, in whichever task that settles.
- **What the program is told does not move with it.** It is told nothing of the canvas today:
  `Present` waits for the worker's GPU (`webgpu/internal/latency.js`) and for the blank of the
  guest's raster. A frame never copied is presented all the same for both and for the statistics,
  and is counted as dropped in the report. A paced game loses none.
- **A picture drawn once, and the end.** A worker that draws and closes in the same task, or is ended
  by its owner at a message from that task, never shows the picture (tried: both stayed blank). A
  worker that outlives the run removes the common case. Where a worker is ended all the same, its
  owner waits for an answer given a turn after the last copy.
- **A hidden tab: not known.** The browser used here cannot hide one. With the canvas not displayed
  at all the worker went on, 2,549 presents in 1.5 s against 2,900 displayed (tried). To be tried in
  a real window before step 3 lands.
- The browser does not make the worker wait at `getCurrentTexture`: 0.069 ms a frame on an NVIDIA L4
  (Doom 3).

## Who reads the shown picture (read, but where marked)

| Reader | Today | After step 3 |
| --- | --- | --- |
| The browser's screenshot (`live.mjs drive` `/shot`), the page's `drawImage` and `toBlob` | the page's canvas | the same (tried: all three see the picture) |
| `game.mjs` `/shot`, `/frames`, the picture of a report, the picture gates | read back from the texture on the engine's device | asked of the worker, which reads its kept picture back; the only way back that is left |
| `GetFrontBuffer(Data)` | the device's last picture, in the worker | the same |
| A read of the screen through GDI | the desktop in the program's memory, with no GPU picture in it | the same |
| `PrintWindow` | not found in the tree | - |
| A recorder of frames | none found; only sound is recorded | - |

## The engine's own GPU device after step 3 (read)

- **Needed by:** Vulkan, which draws on the engine's thread; a run with no worker.
- **Asked, not drawn with:** the adapter's name and features, which the program is told; the worker's
  device answers those as it opens.
- **Made only when asked for** (2026-12-24): by `vkCreateDevice`, or once the graphics worker has
  answered that it does not show. The start waited for an adapter and a device that nobody used.
  What that saves in time and memory is not measured.

## Processes

- A child's devices draw in the same worker already, each frame with its process; its own surfaces go
  the way of the first process's. Whether a present is shown at all is still decided beside the
  process (`seam/present-window.js`), and exclusive mode stays in `module.js`.
- A GPU frame and a desktop picture of one process come by two ways. Each picture carries the time
  its program presented it, taken on that program's own thread (the ring's batch has it already),
  and the screen drops one older than what it was given. Limit: of two presents of one device that
  wait for pipelines at once, a later one done first takes the earlier's time.
- **Vulkan** has a device of its own, and two devices share no texture: its frame crosses the other
  way, a bitmap made on the engine's thread and copied in on the graphics thread, one more kind of
  picture for the same screen. It ends when Vulkan is played in the worker as the others are.

## The conditions

1. A worker that outlives a run holds nothing of it: no view or module of the run's memory, no object
   of the device, no ring. **Gate:** `npm run cdp:player` plays two programs one after the other in
   one canvas and asks the browser's heap for the memories the worker still reaches: none after
   each end, one in a program. So a second program compiles its shaders again, its device being
   another; keeping what is keyed by content for it is not done.
2. What a program is told does not move with what is copied; a frame unseen is counted as dropped,
   and a paced game loses none.
3. A dead worker ends the run, said plainly.

## The steps, each landing by itself

1. **The presenter in its two halves, on the engine's thread.** Gate: the GPU is given the same
   calls, for a process's own surfaces, a child's frames, windows over a GPU picture, exclusive
   mode, gamma, and a run with no worker.
2. **The windows as a table in the run's memory; the shown picture on request** for the tools.
3. **The canvas and the screen go to the worker**, the engine's own surfaces sent as converted bytes,
   as a child's are now. This is the whole of the copy. It waits for the stand's figure, and for the
   worker's way out of one run and into the next. Its tests: the picture drawn once before an exit, a
   device lost and another made, a size changed, the two programs of condition 1.
4. **Surfaces lent where they lie:** the conversion and the upload leave the engine's thread.
5. **What is left over goes:** `framePresenter`, `shown.js`, bitmaps and pixels, `sendFrames`,
   `processDisplay`, and the engine's device where nobody asks for it.

If the stand shows that the copy is not won, the plan ends after step 1.

## By count, for one shown frame of a game (read)

| | Today | After step 3 |
| --- | --- | --- |
| Copies of the picture | 4: kept as the newest, onto the worker's canvas, the bitmap to the engine's texture, onto the page's canvas | 2: kept as the process's picture, onto the canvas |
| At 1920x1080, 8.3 MB each | 33 MB | 17 MB |
| Of those, on the engine's thread | 2 | 0 |
| Messages | the bitmap, and "shown" back | 0 |

For a surface of the program's own of that size the engine's thread writes 8.3 MB converted and hands
them to its device. After step 3 it still writes them once, after step 4 not at all. The kept copy is
needed: a message box over a stopped game is laid on its last frame.

## For the gates

SwiftShader beside a canvas in a worker (tried 2026-12-24, headless Chrome 159 on Linux, five runs
of each set, all five alike):

| Flags | `mapAsync` once the canvas has a context | The canvas is seen |
| --- | --- | --- |
| `--use-webgpu-adapter=swiftshader --enable-features=Vulkan` | fails, the device is lost with it | no |
| and `--use-vulkan=swiftshader --use-angle=swiftshader` | works | yes |
| and `--disable-vulkan-surface` | works | no; the headless shell needs it |

With no canvas it works under the first set too. `cdp:player` tests the real way so. Without
`--enable-unsafe-webgpu` that Chrome gave no adapter at all, SwiftShader's neither (two starts): a
player there has no WebGPU rather than SwiftShader. Windows, macOS and other browsers: not tried.
