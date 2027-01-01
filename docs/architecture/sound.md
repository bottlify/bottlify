# Sound

| Where | What it does |
| --- | --- |
| Page | Before the start, creates the `AudioContext` and loads `worklet.js`; after the start, creates the `AudioWorkletNode` with the run's shared sound directory |
| Engine thread | DirectSound, waveOut, WASAPI's shared-mode streams (`IAudioClient`), DirectMusic and MP3 for Miles. Every time before it yields to the browser, it writes into shared memory what the program has written since, carries over volume and pan, and sends notifications |
| AudioWorklet | Reads the 64 voice slots on its own clock, resamples linearly, applies volume and pan, and mixes it all, in Rust |
| OPFS | Not used |

A DirectSound buffer behaves like a voice on a sound card: a copy of its data lives in shared memory,
and the AudioWorklet reads it from there by itself, like DMA. So the sound does not break up even
while the engine is busy loading or translating code, as long as the program's buffer holds enough
sound. The voice is given at `Play` itself and starts where the cursor was put; opened at the next
pump, it was put where the cursor had run on to meanwhile, and a sound's first milliseconds were lost.

```mermaid
%%{init: {"theme": "base", "flowchart": {"curve": "step", "nodeSpacing": 30, "rankSpacing": 46, "padding": 10}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "primaryColor": "#FFFFFF", "primaryBorderColor": "#2F3A40", "primaryTextColor": "#1B2328", "lineColor": "#5C6970", "clusterBkg": "#F3F5F6", "clusterBorder": "#9AA6AC", "edgeLabelBackground": "#FFFFFF"}}}%%
flowchart TB
  subgraph GC["Program code, x86"]
    DS["DirectSound buffer<br/>Lock, Unlock, Play, Stop"]
    WO["waveOutWrite"]
  end
  subgraph EW["Engine thread"]
    DB["dsound/buffers.js"]
    WM["winmm: block queue"]
    DM["DirectMusic: tracks"]
    MX["Mixer<br/>output/mixer.js"]
  end
  TB["<b>Run's memory</b><br/>voice table, 64 slots,<br/>each two seqlocks;<br/>two arenas of Cellar spans:<br/>voices' copies, queues' rings"]
  RD["<b>AudioWorklet</b><br/>reads on its own clock,<br/>resamples, mixes<br/>output/mix-rust"]
  DS --> DB
  WO --> WM
  DB -->|"Unlock: bytes copied<br/>Play, Stop: header"| MX
  WM --> MX
  DM --> MX
  MX --> TB
  TB --> RD
  RD --> SPK["Speakers"]
```

- **The sound directory** lists active tables in a Cellar seqlock. The device opens a
  table once per opening and keeps the resampler state of each surviving table. A busy writer
  can leave a block silent. The device never waits. A process withdrawing its table first
  removes it from the directory and defers release until the current block ends.
- **The device is Rust** (`output/mix-rust/lib.rs`), a module of 17 KB over the run's memory, which
  the AudioWorklet makes of bytes in its own script. A block is one call, and its two sides are
  copied from where they lie. What the device keeps from block to block lies in the run's memory
  too: a slot's position, tail and lead at the end of its table, and one room beside the
  directory, 12 KB, for the block and the frames being decoded. So a block makes nothing in
  JavaScript. A slot's frames are decoded and folded to stereo as doubles, and interpolated into
  the block. The JavaScript it replaced is the tests' reference (`output/mix.fixture.js`): seeded
  programs on both give the same samples and the same words, to the bit (`output/mix.itest.js`).
- **DirectMusic** parses segment descriptors while the guest owns them. Each download holds one
  range of PCM per named wave. Cellar places small ranges in spans and large ones in pages.
  PCM from a borrowed file is retained once. MPEG decodes directly into its final range.
  Unloading drops the segment's hold. A queued or playing voice keeps its own until it stops.
- **The output's memory** is the run's memory (Cellar), placed for as long as the output stands
  (`outputMemory`): the table, under 32 KiB (`run.place`), the device's states of its slots in it,
  and two arenas of Cellar spans that grow by steps and give an emptied one back (`run.spans`),
  whose places the table's words name: the copies of buffers, by 1 MiB to 4 to 16 at the most, by
  the bottle's RAM (`reservedOf`), and the queues' rings, by 512 KiB, with room for one in every
  slot. The engine writes them and the AudioWorklet reads them in place; the page, a rebuilt
  machine and a process in a worker are handed the table (`{ table }`). A process that runs beside
  another with an output of its own gives its output back as it goes; the run's own output, where
  the page hands it none, is placed the same way by the run's system. It is made at the program's
  first sound device - DirectSoundCreate, waveOutOpen, an `IAudioClient`, DirectMusic's InitAudio,
  a film's sound (`openOutput`) - not with the machine, so a program that plays nothing holds
  none; the page is told of it then (`sound-table`, `id: 'run'`). With no room for it that call
  answers that there is no device, as Windows does without one (DSERR_NODRIVER, MMSYSERR_NODRIVER,
  AUDCLNT_E_DEVICE_INVALIDATED), said once. A process in a worker is handed the table as memory,
  so its parent's output is made as it starts.
- **A slot** is two Cellar primitives and a span, each with one writer: the engine's words, a seqlock the
  engine writes and the AudioWorklet copies whole (`KIND`, `RATE`, `CHANNELS`, `BITS`, `GAIN`, the
  left and right cut, `LOOPING`, the span's place, and the commands); the device's
  words, a seqlock only the AudioWorklet writes (`POSITION`, `LAPS`, `ENDS`, `MIXED_FRAMES`,
  `HELD`); and a voice's copy of its buffer in the one arena, or in the other a queue's byte ring of
  64 KiB of PCM, which the engine writes and the AudioWorklet consumes. A
  format changed while the device reads is never mixed half old and half new. What either side
  once cleared in a shared word is a numbered command: `Play` gives `PLAY` a number of its own and
  the device answers the end of a one-shot with that number (`ENDED`); a cursor move is `SEEK`
  answered by `SOUGHT`; a stream is `STREAM` answered by `GAVE_UP`; a close is answered by `FREED`.
  Which slots are held is a Cellar table of slots: a mixer on any thread - a process in a worker
  of its own plays on the run's table - claims a free one. The span is placed by
  the mixer of the process that plays it on whatever thread it runs (`spans.placeIfRoom`). It goes
  back only once the AudioWorklet has said the closed slot freed: the mixer that releases
  the claim then (`settle`, each turn and before a claim) gives the span back, so no
  span is placed again while a slot still reads it. A process replaced closes the slots still its
  own. A span placed on another thread than the table's maker's is lent to the maker, so the run's
  repair of a thread said gone - a process's worker that died - leaves it placed; the maker closes
  the slots that thread left open (its `settle`, when the process is gone), and the spans follow
  once freed. No process sets part of the arena aside for another. When the
  engine first sees a buffer playing, it copies it whole; after that, only what the program
  changed between `Lock` and `Unlock`. `Stop` writes `PLAY = 0`.
- **The play cursor** shows how far the AudioWorklet has read (`POSITION` and `LAPS`, or a `SEEK`
  it has not made yet), and the write
  cursor runs 30 ms ahead. So `GetCurrentPosition` and position notifications match what is actually
  heard.
- **Four calls of a buffer are answered in the guest**: GetCurrentPosition, GetStatus, Lock and
  Unlock (`dsound/inguest.js`), which a sound engine makes many times a frame. The host keeps a row of
  words for the buffer in the program's memory (`dsound/buffer-rows.js`), written as the device
  reports: the cursors with the count of the time-stamp counter they were true at, which the guest carries on by
  the clock. A status only a call changes - stopped, or going round - stands until the host
  answers one; of a sound played once the row says what the last pump saw, so its end is told up to
  a pump late, as its cursor is. A range given back stays in the row until the host copies it to the device, at its
  next look or before any call it answers itself. It answers what the row does not: a row
  older than 10 ms, a buffer that notifies or has effects, a second lock while one is out, and a
  pointer that is not into the caller's own stack, where alone a write cannot fault. The audio
  report's `inGuest` counts what the guest answered, and the rest by why it was the host's.
- **A pump looks at what something happened to.** A buffer whose voice plays is watched by a small
  module in Rust (`dsound/looks-rust/lib.rs`), which reads the device's words and the buffer's row
  where they lie, a thousand times a second, and writes the device's reports into the row where the
  guest reads it. JavaScript looks at the buffer again when its Play ended, it came half a lap on,
  a range of it was unlocked in the guest or a call came for it; every buffer is looked at while no
  device takes the sound. With 29 voices that is 1.1 % of the engine's thread in place of 7.2
  (`dsound/looks.itest.js` holds the two ways to the same answers, events and samples).
- **A streaming buffer** is one the program keeps writing as it plays, the way the Miles and FMOD
  mixers do. A voice does not play past what has been written: if the program is late, silence plays,
  not the previous lap again. If the wait lasts longer than max(250 ms, one lap of the buffer), the
  voice stops waiting and goes on round.
- **Effects** (`SetFX`) are DMOs made through COM and run in place, in the guest, over a copy of
  what the program wrote: over a span when it is unlocked and over the whole buffer at Play. The
  voice and the mix then play that copy (`effectedWindow`), the program's samples left as they
  are. The standard effects are `dsound/effects.js`; they keep their parameters and change
  nothing yet (`roadmap/decisions.md` A264).
- **The audio adapter.** A queue track - waveOut's, WASAPI's - tells the program its sound was
  taken `DEVICE_LEAD_MS` (80 ms, `output/table.js`) before the AudioWorklet plays it, as a sound
  card's FIFO takes it ahead of the speaker, never past what was written and not while the track
  is held, as a stream is before its Start (`playedBytes`). What comes to an empty track is played once
  that much is behind it, or 80 ms after it came, so a sound of 80 ms or more written at once
  starts at once and a shorter queue starts with its lead (`hasLead`). A sound at hand whole -
  PlaySound's, a DirectMusic wave - waits for none. A turn of the engine's
  thread up to that long (a busy frame, 40 ms at worst under a virtual machine) does not reach the
  speaker, whatever queue the program keeps. `played()`, which films are timed by, stays what was
  heard.
- **waveOut** is one track per device. A track holds 64 KB: `waveOutWrite` copies what it has room
  for at once and the rest as it drains, read where the program's block lies (`winmm/player.js`,
  which PlaySound's and MCI's sounds go through too), and `WOM_DONE` arrives when the adapter has taken it.
- **A call that lasts a sound** - PlaySound without `SND_ASYNC`, MCI's `play ... wait` - ends when
  the adapter has taken all of it.
- **Sound nobody hears plays by the clock** (`createTrack`, `output/mixer.js`), whichever API made
  it: a track there is no slot for, and every track while the AudioWorklet takes no block for half
  a second of the host's clock, as on a page before its first click. A looping DirectSound buffer
  waits 150 ms for one that never took a block, as games pace themselves by its cursor; what is
  queued or plays once waits the half second, to be heard from its start. It takes room and gives
  it back at its own rate,
  so a program that writes as room comes neither stands nor races; it is told as a loss, once for
  each reason. A track takes a slot as soon as one is free, and once the AudioWorklet runs is heard
  from where it has come to. A closed slot is the AudioWorklet's to free, once it has begun its
  first block; the report's `slotsHeld` counts those not free, closed ones among them. A
  device that played and stops is not told from one between two bursts any sooner: each such stop
  holds a program's cursor for that half second. The short wait has a price: of a looping tone of
  a second whose device begins 400 ms late, 708 ms are heard. A page that opens its speaker in the
  click begins far sooner, in at most 23 ms in Chrome and 38 in WebKitGTK (24 and 10 runs, Linux,
  no sound card).
- **WASAPI** shared-mode streams hand what `ReleaseBuffer` released to their track at once; the
  padding is what the adapter has not taken yet. An event-driven stream's event is set when the
  program has a period's room, looked at twice a period by a timer the kernel's clock fires on the
  host, so its wakes follow the device and not the guest's clock.
- **MP3 for Miles.** In place of the program's own `Mp3dec.asi`, our provider runs, attached through
  `mss32.dll`'s `RIB` entry points; the same decoder is the ACM's MPEG Layer-3 codec. Decoding is
  our own layer III decoder in Rust (`audio/asi/layer3-rust/lib.rs`, from ISO/IEC 11172-3 and
  13818-3), a module of 22 KB over the run's memory, held to the JavaScript it replaced sample for
  sample (`layer3.itest.js`). A stream holds one 32 KiB region of guest memory - a frame's samples,
  the decoder's state (bit reservoir, IMDCT overlap, synthesis buffer) and an input window - and
  the numbers every stream decodes by lie once in the run, 110 KB, from the first frame on. A seek starts decoding over at the byte named, its first frame silent where it
  reaches back before it; a frame decoded as silence is a loss.
- **Limits.** With no free slot, or no room for its copy in the arena (a span lies in the smallest
  block of a power of two that holds it), a buffer plays through a
  queue track, and its cursor follows the clock instead. The rest (3D sound, capture) is in
  [`core/limits.md`](../core/limits/README.md#sound).

Where to look in the code: [`core/src/layers/audio/`](../../modules/core/src/layers/audio/): `output/mixer.js`, `output/table.js`,
`output/mix-rust/lib.rs`, `output/worklet.js`, `dsound/buffers.js`, `asi/provider.js`; waveOut and PlaySound are
[`core/src/layers/win32/winmm/functions.js`](../../modules/core/src/layers/win32/winmm/functions.js),
MCI [`mci.js`](../../modules/core/src/layers/win32/winmm/mci.js) with its wave device in
[`mci-wave.js`](../../modules/core/src/layers/win32/winmm/mci-wave.js).
