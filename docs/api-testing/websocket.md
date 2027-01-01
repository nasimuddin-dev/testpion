---
title: "WebSocket"
description: "Connect to WebSocket, Socket.IO, MQTT and Kafka, send messages and events (with acknowledgements), subscribe and publish, read and produce Kafka topics, save connections in folders, and read clear connection errors."
---

::: v-pre

# WebSocket

The **WebSocket** editor connects to a `ws://` or `wss://` server, sends messages and shows every message in both directions. Open it from the Collections explorer (a saved connection, or **+** ▸ **WebSocket, Socket.IO, MQTT or Kafka**); it shares the tab bar with the other request editors.

1. Enter the URL (variables such as `{{wsUrl}}` resolve from the active environment) and, if the server expects them, **Subprotocols** (comma separated) and **Handshake headers** (e.g. `Authorization`).
2. Click **Connect**. Cookies from the [cookie jar](./cookies.md) for the URL's domain are sent with the handshake.
3. Write a message (JSON or any text) and click **Send**.

The message log lists sent (↗), received (↙) and connection (ⓘ) messages with their time. The *Connected* message says how long the connection took and where the time went: DNS lookup, TCP connect and TLS handshake (on a new connection) and the upgrade handshake. Its header counts the messages and bytes in each direction and draws a sparkline of messages per second over the last minute. Filter it by text or direction, and click a message to see it in full (JSON as a tree). Connecting, sending and closing also appear in the [console](./rest.md#console).

**Save the log:** the down arrow at the right end of the message log's bar saves every message kept (not only the filtered ones) as JSON Lines, CSV, text or JSON, the same for Socket.IO, MQTT and Kafka; **Copy** sits before it. A CSV cell that a spreadsheet would run as a formula is written as text. See [Save and export results](/getting-started/save-and-export-results).

On an environment marked as **production**, a message sent over an open WebSocket, Socket.IO, MQTT or Kafka connection asks first ([Production](/api-testing/environments#production)); from the CLI, a run that sends one needs `--allow-production`.

## Socket.IO

Switch the protocol to **Socket.IO** to talk to a [Socket.IO](https://socket.io) server:

- The URL is the server and the namespace, e.g. `http://localhost:3000/chat` (`https://` for TLS). Set the **path** if the server doesn't use `/socket.io`.
- **Auth** is the handshake's auth payload (JSON), e.g. `{ "token": "{{accessToken}}" }`; handshake headers work too.
- On **Emit**, give the **event name** and its arguments as JSON (a JSON list sends several arguments). Tick **Acknowledgement** to wait for the server's reply (callback); it appears as `ack <event>`.
- Every event the server sends appears with its name. A refused connection shows the server's reason (e.g. `not authorized`).

The demo servers include a Socket.IO namespace: `http://127.0.0.1:4015/chat` (emit `say`; the server broadcasts `said` and acknowledges).

## MQTT

Switch the protocol to **MQTT** to talk to an MQTT broker (MQTT 3.1.1 or 5), e.g. for IoT devices or event pipelines:

- The URL is the broker: `mqtt://host:1883`, `mqtts://host:8883` for TLS, or `ws://` / `wss://` with the path (often `/mqtt`) for brokers behind WebSocket. Leave **Client ID** empty for a random one.
- **Subscriptions** lists the topic filters to receive (`+` matches one level, `#` the rest), each with its QoS. They are subscribed when you connect; while connected, adding or removing one subscribes or unsubscribes at once.
- **Connection** has the username, the password and the protocol version. Put the password in a [secret variable](./environments.md#secrets) and enter `{{mqttPassword}}`: only a variable reference is saved. A typed password is masked and used until you close the app, never written to the draft or the saved connection.
- On **Publish**, give the topic, the QoS (0 at most once, 1 at least once, 2 exactly once) and **Retain** if the broker should keep the message for new subscribers. The payload is text (JSON or anything else); `{{variables}}` resolve in the topic and the payload.
- Every message shows its topic (and *retained* for a retained message); the filter matches topics too.

The demo servers include a broker: `mqtt://127.0.0.1:4016`. Subscribe to `clinic/+/vitals` to see two monitors report every 2 seconds, and publish `{ "action": "recheck" }` to `clinic/7/commands` to get an answer on `clinic/7/acks`.

## Kafka

Switch the protocol to **Kafka** to read and produce the topics of a Kafka cluster:

- The URL is the cluster's bootstrap brokers: `kafka://host:9092`, several separated by commas (`kafka://a:9092,b:9092`), `kafkas://` for TLS listeners.
- **Topics** lists the topics to read, each **from the beginning** (what the topic holds already, then new messages) or only new messages. They are read when you connect; while connected, adding or removing one applies at once and leaves the others alone (each topic is read by a consumer of its own). Only new messages means the messages produced from the moment you add it. **Topics** on the right lists the cluster's topics to pick from. Reading uses consumer groups of its own (`testpion-…`), so it never takes messages away from your real consumers; set **Consumer group** under **Connection** only when you mean to.
- On **Produce**, give the topic, an optional **key** (the same key always goes to the same partition) and the value; **Message headers** adds headers. `{{variables}}` resolve in all of them.
- **Connection** has the SASL mechanism (PLAIN, SCRAM-SHA-256, SCRAM-SHA-512), username and password (`{{kafkaPassword}}`: only a variable reference is saved), and the consumer group.
- Every received message shows its topic, partition and offset, and its key; selecting one shows its headers above the value.

The demo servers include a broker: `kafka://127.0.0.1:4017`. Read `clinic.events` from the beginning to see three events; any other topic is created when you use it.

Kafka tests look like MQTT tests:

```yaml
- name: An order is confirmed
  type: kafka
  url: "{{kafkaBrokers}}"
  subscribe:
    - { topic: order-confirmations }          # new messages; fromBeginning: true reads what is there
  send:
    - { topic: orders, key: order-42, value: { id: 42 }, headers: { source: testpion } }
  waitMs: 3000
  assertions:
    - { type: equals, path: "$.received[0].key", expected: order-42 }
```

Each received message is `{ topic, key, partition, offset, headers, data }`, with `data` parsed as JSON when it is JSON.

## Saved connections

Saved connections (URL, subprotocols, handshake headers and the message) belong to a [collection](./collections.md) and are listed in the Collections explorer in their collection folders, next to the folders' other requests of any kind:

- **Save** stores the current connection, or saves the changes to the one you opened (the tab shows a dot while there are changes). A new connection asks for its name, collection (or a new one) and folder: every saved connection is in a collection. An unsaved tab connects and sends all the same.
- Click a connection in the explorer to open it. Its `⋯` / right-click menu has **Open**, **Save as test…**, **Copy URL**, **Rename**, **Duplicate**, **Move to collection ▸** (a collection's top level or one of its folders) and **Delete…**; drag it onto a folder or another collection to move it there.
- A new connection: the **+** at the end of the tab bar, or **New request ▸ New WebSocket request**, **New Socket.IO request**, **New MQTT request** or **New Kafka connection** in the menu of a collection or a folder (it is saved there).

**Saved messages:** above the message editor, **Save message** keeps the current message under a name (for Socket.IO, with its event), and the list next to it puts one back in the editor to send again. They are saved with the connection, so a connection can carry the handful of messages you send to it (subscribe, ping, unsubscribe …).

Saved connections live in the workspace (`library/websocket.json`, each with its collection's id). Variables of that collection and its folders work in them too. Use `{{variables}}` for tokens in headers, and keep the values in [secret variables](./environments.md#secrets).

## WebSocket tests

**Test** in the editor's toolbar (or **Save as test…** in the **⋯** at the end of its breadcrumb line) writes the connection as a test file under `tests/websocket`: connect, send the message, check that something comes back.

A test file with `type: websocket` connects, sends messages in order, listens for `waitMs`, and closes. The assertions run on:

- `$.received`: each message the server sent, parsed as JSON when it is JSON. With Socket.IO, each item is `{ event, data }`; with MQTT, `{ topic, data }`.
- `$.messages`: everything, with direction and time.
- The plain text of the received messages, for `contains` without a path.

A test that can't connect is an error that gives the reason.

```yaml
name: Echo server replies
type: websocket              # socketio for Socket.IO (or an http(s):// URL)
url: "{{wsEcho}}"
send:
  - hello                    # a text frame
  - { type: ping, id: 1 }    # objects are sent as JSON
waitMs: 1500
assertions:
  - { type: status, expected: 101 }            # connected (Switching Protocols)
  - { type: equals, path: "$.received[0]", expected: hello }
  - { type: equals, path: "$.received[1].type", expected: ping }
```

For Socket.IO, `send` items are `{ event, args, ack }`. Add `path:` if the server doesn't use `/socket.io`, and `auth:` for a handshake payload. The same exchange works from the terminal with [`testpion ws`](../cli/reference.md), and for AI agents with the `realtime_exchange` MCP tool.

For MQTT, use `type: mqtt` (or an `mqtt://` URL): `subscribe` lists topic filters, `send` items are `{ topic, payload, qos, retain }` and are published after subscribing, and `username` / `password` log in (use a variable for the password).

```yaml
name: A recheck command is acknowledged
type: mqtt
url: "{{mqttBroker}}"          # mqtt://127.0.0.1:4016
subscribe: [clinic/7/acks]
send:
  - { topic: clinic/7/commands, payload: { action: recheck }, qos: 1 }
waitMs: 1000
assertions:
  - { type: equals, path: "$.received[0].topic", expected: clinic/7/acks }
  - { type: equals, path: "$.received[0].data.ok", expected: true }
```

From the terminal, [`testpion mqtt`](../cli/reference.md#mqtt) subscribes, publishes and prints what arrives; AI agents use `realtime_exchange` with `mode: mqtt`.

### How long to listen, and what is measured

`wait` is how long the step listens after sending. With `events: 3` it stops as soon as three messages arrived (`wait` is then the longest it will wait), and it fails when fewer came in time:

```yaml
- name: The order is confirmed on the socket
  type: websocket
  url: "{{wsUrl}}"
  send: ['{"type":"subscribe","order":"{{orderId}}"}']
  events: 1
  wait: 5000
```

Every WebSocket, Socket.IO, MQTT and Kafka step records how long connecting took and how long the first message took after the first send, with the messages sent and received. In a [load test](/performance/load-testing) of a flow these are reported apart from the step's whole time (**Realtime**: connecting and first message, p50 and p95), which is the end-to-end latency of a publish and its consume when one step does both. Server-sent events need nothing special: an HTTP step reads the stream.

### Check messages against an AsyncAPI document

The `asyncapi` check is contract testing for realtime APIs: every received message must be one of the messages its channel declares in an AsyncAPI 2 or 3 document. The channel is the message's topic (MQTT, Kafka) or event (Socket.IO), matched against the channels' addresses with their `{parameters}`. For plain WebSocket, name the channel in the check.

```yaml
assertions:
  - { type: asyncapi, spec: specs/clinic-events.asyncapi.yaml }
  - { type: asyncapi, spec: specs/prices.asyncapi.yaml, channel: /prices }    # WebSocket
```

A message that matches none of its channel's messages fails the check, with what is wrong (`message 2 on clinic.{clinicId}.appointments: /reason must be equal to one of the allowed values`). So does a message on a topic the document doesn't have, unless `allowUnknownChannels: true`. The document can be any file in the workspace, or the document itself inline under `spec`.

## When a connection fails

The reason is shown in the message log, with what to try:

| Message | What it means |
|---|---|
| *Can't find the server "…" (its name doesn't resolve)* | The host name doesn't exist (a typo, or a service that was retired). |
| *Nothing is listening on host:port (connection refused)* | The server isn't running, or the port is wrong. |
| *The server answered HTTP 401 / 404 … instead of opening a WebSocket* | The URL isn't a WebSocket endpoint, or the server wants credentials (add them under **Handshake headers**). |
| *… doesn't use TLS on this port, but the URL starts with wss://* | Use `ws://`. |

The demo servers include a WebSocket echo server: `node examples/servers/demo-servers.mjs`, then connect to `ws://127.0.0.1:4013`. For a server of your own that greets, answers by rule and pushes on a timer, see the [WebSocket mock server](./mock-servers.md#websocket-mock-server) (`testpion mock ws`).

:::
