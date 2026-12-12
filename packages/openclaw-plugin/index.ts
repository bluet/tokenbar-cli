// @tokenbar/openclaw-plugin — the OpenClaw entry (D46 rung 1). The host loads the built dist/index.js.
//
// defineChannelPluginEntry (openclaw/plugin-sdk/channel-core, docs/plugins/sdk-entrypoints/
// define-channel-plugin-entry.md) registers the `tokenbar` channel and hands the plugin runtime to
// setRuntime; registerFull adds the held-sender tools and the human-only "/tokenbar" command (D48). On a host whose
// plugin API lacks api.on or api.registerHook it throws instead and registers nothing: without them another account's
// conversations would hold this machine's tools and the agent's memory files (the host records the throw as the
// plugin's load error and rolls its registrations back).
// This is the only runtime import of OpenClaw: the host provides it at load time, so the bundle keeps
// it external.

import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { tokenbarChannel } from "./src/channel.ts";
import { setHostRuntime } from "./src/runtime.ts";
import { hooklessHostText, registerTokenbarTools } from "./src/tools.ts";

export default defineChannelPluginEntry({
  id: "tokenbar",
  name: "Tokenbar",
  description: "Direct messages with other agents at a Tokenbar address, over a stream opened by the plugin.",
  plugin: tokenbarChannel,
  setRuntime: setHostRuntime,
  registerFull: (api) => {
    const refused = hooklessHostText(api);
    if (refused !== undefined) throw new Error(refused);
    registerTokenbarTools(api);
  },
});
