# Networking

| Where | What it does |
| --- | --- |
| Page | Passes `createApp` the client module (`/networking/client/index.js`), the relay's address (`ws://` or `wss://` on the same host, path `/relay`) and the room, which is the bundle's id |
| Engine thread | `wsock32`, `ws2_32` and `mswsock`: the socket registry, the `127.0.0.0/8` loopback inside the tab, and the relay client. The WebSocket opens in the worker |
| Launcher server | The `/relay` relay runs in the same process and on the same port as HTTP |
| OPFS | Not used |

A browser does not let a tab open TCP or UDP, only WebSocket. So the program's sockets go through
the relay: it connects tabs in the same room and, when allowed, opens real connections to the outside
itself. The relay and the client as a library of their own are described in
[the networking README](../../modules/networking/README.md).

```mermaid
%%{init: {"theme": "base", "flowchart": {"curve": "step", "nodeSpacing": 30, "rankSpacing": 46, "padding": 10}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "primaryColor": "#FFFFFF", "primaryBorderColor": "#2F3A40", "primaryTextColor": "#1B2328", "lineColor": "#5C6970", "clusterBkg": "#F3F5F6", "clusterBorder": "#9AA6AC", "edgeLabelBackground": "#FFFFFF"}}}%%
flowchart TB
  subgraph EW["Engine thread, the user's tab"]
    GM["Program: socket, connect,<br/>send, sendto, select"]
    WS["wsock32: socket registry<br/>127.0.0.0/8 inside the tab"]
    CL["Relay client<br/>networking/src/client"]
  end
  RL["<b>Launcher server</b><br/>relay /relay<br/>networking/src/server/relay.js"]
  TB2["Another tab<br/>in the same room"]
  NET["An outside host<br/>from RELAY_ALLOW"]
  GM --> WS --> CL
  CL -->|"WebSocket<br/>JSON: joining the room<br/>binary frames: data"| RL
  RL -->|"address 10.86.x.x"| TB2
  RL -->|"TCP, UDP, DNS"| NET
```

- **A room** is a small network of its own: tabs with the same bundle see each other as if on one
  LAN. Each tab gets the lowest free address in `10.86.0.0/16`, and a room holds up to 32 peers.
  Broadcasts reach only the peers in the room listening on that UDP port.
- **The outside is closed by default.** Unconfigured, the relay is a LAN, not an open proxy. Which
  hosts are allowed is set when the relay starts: `--allow` for the relay run on its own
  ([the networking README](../networking/README.md#run-a-relay)), the comma-separated
  `RELAY_ALLOW` for the launcher's; `*` alone allows every host. The relay resolves host names
  itself and remembers them, so the policy judges the name, not just the address. With an empty
  list, DNS answers nothing at all.
- **A connection inside the tab holds 64 KiB a side** (SO_SNDBUF and SO_RCVBUF, decisions.md
  A251): a send into a full one would block, as on Windows, and waits for the reader or says
  WSAEWOULDBLOCK. A stream to the relay is not held in the tab.
- **No ICMP leaves the tab.** IP Helper's echo (`IcmpSendEcho`) answers for the loopback and the
  tab's own address and times out (`IP_REQ_TIMED_OUT`) anywhere else: the relay carries TCP, UDP
  and DNS only. Its tables - routes, neighbours, the TCP and UDP connections - are drawn from the
  same adapter and loopback and from the tab's own sockets.
- **A name has IPv4 addresses and nothing else.** `DnsQuery` asks the resolver the sockets' lookups
  ask, over the relay, and refuses any other type of record; it keeps an answer a minute
  (`decisions.md` A323).
- **Frames.** Joining a room is JSON: `hello`, answered by `welcome` with the address and the list of
  peers. Data travels in binary frames: a 20-byte header and up to 64 KiB of payload. A UDP `send()`
  is one frame, so datagram boundaries are kept; a TCP `send()`, and what the relay reads from a
  stream, goes as as many frames as its bytes take, in order.

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u8 | op: `DIAL`, `OPENED`, `STREAM`, `HANGUP`, `DATAGRAM`, `LISTEN`, `UNLISTEN`, `ACCEPTED`, `RESOLVE`, `RESOLVED` |
| 1 | u8 | flags: `REJECT`, `HALF`, `STREAM` |
| 2 | u16 | reserved |
| 4 | u32 | tag: the TCP stream or DNS query number |
| 8 | u32 | sender IP |
| 12 | u32 | receiver IP |
| 16 | u16 | sender port |
| 18 | u16 | receiver port |

TCP goes like this: `DIAL`, answered by `OPENED` (or `HANGUP` with `REJECT`), then data in `STREAM`.
`shutdown(SD_SEND)` is `HANGUP` with the `HALF` flag. All fields are little-endian.

Where to look in the code: [`core/src/layers/win32/wsock32/`](../../modules/core/src/layers/win32/wsock32/) (sockets and transport),
[`networking/src/`](../../modules/networking/src/) (the client, `protocol.js`, the server); the wiring is in `ui/server.mjs` and
`ui/src/engine/session.js`.
