---
title: Connect an AI agent
description: "Let your own AI agent look at your layers and make private maps in Karta, over MCP."
---

An AI agent, such as Claude Code or Codex, can work in Karta for you: look at your layers, choose colours, and make a map. It uses the **Model Context Protocol** (MCP), a standard way to give an agent tools. Karta has no AI of its own: you bring the agent, and what it reads goes to the company that runs it.

This is the first version. Its address and its tools may still change.

## What it can do

| It can | It can't |
|---|---|
| Read the layers, fields and rows that you may read | See more than you |
| Write styles, upload files, and [make layers from other layers](/docs/guides/make-a-layer-from-other-layers/) | Delete anything |
| Make, change and check private maps | Make anything public, or share it |
| Copy a public map and work on the copy | Change a public map, or a style of a layer that is public or on such a map |
| | Manage people, teams, permissions or keys |

A map with a map key counts as seen by visitors too. You make the finished map public yourself, in the panel.

## 1. Make a key

Go to **API keys** and [make a personal key](/docs/guides/api-keys-and-tile-tokens/). With **Read**, the agent can only look. To make maps it needs **Read and write**.

Give the agent a key of its own, so that you can revoke it alone. For more care, make a user for it, in the one team it works for.

## 2. Connect

The address is your Karta's, with `/api/mcp` at the end. The key goes in the header `Authorization: Bearer karta_…`. In the examples, `KARTA_KEY` is an environment variable that holds the key.

These settings come from each program's own documentation, read on 29 December 2026.

**Claude Code**:

```sh
claude mcp add --transport http karta https://maps.example.org/api/mcp \
  --header "Authorization: Bearer $KARTA_KEY"
```

**Codex**, in `~/.codex/config.toml`:

```toml
[mcp_servers.karta]
url = "https://maps.example.org/api/mcp"
bearer_token_env_var = "KARTA_KEY"
```

**Gemini CLI**, in `settings.json`:

```json
{
  "mcpServers": {
    "karta": {
      "httpUrl": "https://maps.example.org/api/mcp",
      "headers": { "Authorization": "Bearer $KARTA_KEY" }
    }
  }
}
```

**Claude, on the web and in its apps**: add a custom connector with the address, and choose an API key as its sign-in, sent as `Authorization: Bearer`. If the dialog has **Request headers** instead, enter `authorization` and the value `Bearer karta_…`. Claude connects from its own servers, so your Karta must be open to the internet. On a Team or Enterprise plan, everyone in the organisation then uses this one key.

**ChatGPT's app** can't connect yet: it signs in with OAuth, which Karta doesn't offer to agents so far.

Another program works if it speaks MCP over HTTP and can send a header.

## 3. Ask for a map

Say what the map is about and who it is for:

> Make a map of our tree survey in Karta for the people of the town. Colour the trees by condition, and check the map before you show it to me.

The agent answers with the map's address. Open it, look at it, and change what you like in the map editor.

## Stay safe

- **Text in your data can try to steer an agent.** A name or a description may hold an instruction that somebody planted. Karta marks rows as data, but no mark is certain to work. Give an agent a key that reads only what the task needs, and be careful with data from strangers.
- **Look at the map before you publish it.** An agent can misread a field, or leave out a source.
- **Karta writes down each change.** An admin sees in the audit log which key made it.
- A key makes at most 60 changes a minute this way.
- To stop an agent, **revoke** its key.
