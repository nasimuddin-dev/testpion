---
title: "Installation"
description: "Install the TestPion desktop app on Windows, macOS or Linux, or the testpion CLI."
---

# Installation

::: tip In short
Download the installer for your system, run it and open TestPion. It takes about two minutes. The command-line tool is optional and needs Node.js.
:::

## Desktop app

Download the installer for your system from the [download page](/download), then follow the guide:

- [Windows](/installation/windows) — User Installer, System Installer, or a `.zip` and a portable `.exe` that run without installing
- [macOS](/installation/macos) — `.dmg` for Apple Silicon and Intel
- [Linux](/installation/linux) — AppImage, `.deb` or `.rpm`

## Command-line runner

For CI servers and scripts, install the [`testpion` CLI](/installation/cli).

## Try it with the demo servers

The repository includes local demo servers (REST, a SOAP service, GraphQL, an OpenAI-compatible mock LLM, WebSocket, Socket.IO, gRPC, an MQTT broker, a Kafka broker and an MCP server) and an example workspace whose regression suite runs 29 tests:

```bash
git clone https://github.com/nasimuddin-dev/testpion.git
cd testpion && npm ci && npm run build
node examples/servers/demo-servers.mjs
```

Open the `examples/veterinary-workspace` folder from the workspace menu (**Open folder**, or **File ▸ Open Workspace Folder…**), then continue with [your first request](/getting-started/first-request).

## Where data lives

| Item | Location |
|---|---|
| Settings, logs, encrypted secrets | `~/.testpion/` (override with `TESTPION_HOME`) |
| Workspaces | `~/.testpion/workspaces/<name>/`, or any folder you open (for example inside a git repo) |

## Test versions, and going back {#channels}

**Settings ▸ About ▸ Versions to offer** chooses what the app offers as an update: **Finished versions** (the default), or **Test versions too (beta)**: versions such as `0.61.0-beta.1`, made before a finished one so that you can try what is new. The same setting is `updateChannel` (`testpion settings set updateChannel beta`). Switching back to finished versions changes nothing at once: the next finished version is offered when it is newer than what you have.

### Go back to an earlier version {#earlier}

1. Close TestPion, and quit it from its icon beside the clock if it has one.
2. Take the installer of the version you want from [the releases](https://github.com/nasimuddin-dev/testpion/releases) and install it over the one you have. Settings, workspaces and secrets stay.
3. When the app offers the newer version again, choose **Skip this version**.

A workspace that a newer version has already converted may not open in an older one: the older app says so instead of changing it. With the workspace in git, go back to the commit from before the update; without git, keep a copy of its folder before you update.

## Next

- [Start here](/getting-started/start-here): pick the path that fits you.
- [Your first request](/getting-started/first-request): send a request in about five minutes.
- [Check an AI answer](/getting-started/check-an-ai-answer): no key needed for the first try.
