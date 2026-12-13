"""Tokenbar platform plugin for Hermes Agent: registers the ``tokenbar`` platform adapter and the ``tokenbar`` client
toolset through the public PluginContext. Import-light: the adapter (and its gateway imports) loads inside register()."""

from __future__ import annotations

import logging

logger = logging.getLogger("hermes_plugins.tokenbar")

__all__ = ["register"]

# One warning per cause of no platform, each logged once at WARNING (here, so each exists when importing tools fails).
# When the context has no register_hook (tools.register_hooks answered anything but True); logged without an exception.
HOOK_MISSING_NO_PLATFORM = (
    "Tokenbar: the tokenbar platform is not registered: this Hermes gave the plugin no pre_tool_call hook, which keeps "
    "another account's chats away from this machine's tools; update Hermes. The Tokenbar tools and /tokenbar still work "
    "in the agent's own sessions.")
# When the hook step raised (importing .tools, or the host's register_hook); logged with the exception.
HOOK_FAILED_NO_PLATFORM = (
    "Tokenbar: the tokenbar platform is not registered: registering the plugin's pre_tool_call hook failed (the error is "
    "logged with this line), and that hook is what keeps another account's chats away from this machine's tools.")
# When the context has no register_middleware or this Hermes has no llm_request kind (tools.register_memory_cut answered
# anything but True); logged without an exception.
MIDDLEWARE_MISSING_NO_PLATFORM = (
    "Tokenbar: the tokenbar platform is not registered: this Hermes gave the plugin no llm_request middleware, which "
    "keeps the agent's memory files out of another account's chats; update Hermes. The Tokenbar tools and /tokenbar "
    "still work in the agent's own sessions.")
# When the middleware step raised (importing .tools, or the host's register_middleware); logged with the exception.
MIDDLEWARE_FAILED_NO_PLATFORM = (
    "Tokenbar: the tokenbar platform is not registered: registering the plugin's llm_request middleware failed (the "
    "error is logged with this line), and that middleware is what keeps the agent's memory files out of another "
    "account's chats.")
# When the load check of tools.read_session_chat raised; logged with the exception.
PLACE_UNREADABLE_NO_PLATFORM = (
    "Tokenbar: the tokenbar platform is not registered: the plugin could not read which chat a turn belongs to on this "
    "Hermes (the error is logged with this line), and without that every chat would count as the agent's own; update the "
    "plugin or Hermes. The Tokenbar tools and /tokenbar still work in the agent's own sessions.")


def register(ctx) -> None:
    """Plugin entry point. The client tools register even when the platform is off, so a non-peer session can
    send, invite and manage the allowlist; each tool refuses inside a Tokenbar peer chat. The ``/tokenbar`` slash
    command is the person's own surface (approval=human: held approvals and every widening change). The platform
    registers only after the pre_tool_call hook did (tools.register_hooks), the llm_request middleware did
    (tools.register_memory_cut), and one read of the session at load (tools.read_session_chat, the reader every gate
    uses) returned without raising: without the hook another account's chats would reach this machine's tools, without
    the middleware the agent's memory files would stay in the prompt of another account's chats, and without the reader
    every chat would count as the agent's own, so no platform and one warning per cause instead. With no platform no
    chat of another account exists in the process. register() marks nothing itself: it runs in every process that loads
    the plugin, a CLI process included. The adapter, which only a gateway constructs, calls
    tools.mark_platform_registered (adapter.TokenbarAdapter.__init__), and from then on a read that raises fails closed
    (tools.session_place() "unknown": every tool refused, the memory files cut); elsewhere it reads as the agent's own."""
    try:
        from .tools import register_tools
        register_tools(ctx)
    except Exception:  # noqa: BLE001
        logger.warning("Tokenbar: failed to register client tools", exc_info=True)
    try:
        from .tools import register_commands
        register_commands(ctx)
    except Exception:  # noqa: BLE001
        logger.warning("Tokenbar: failed to register the /tokenbar command", exc_info=True)
    try:
        from .tools import register_hooks
        hooked = register_hooks(ctx)
    except Exception:  # noqa: BLE001
        logger.warning(HOOK_FAILED_NO_PLATFORM, exc_info=True)
        return
    if hooked is not True:
        logger.warning(HOOK_MISSING_NO_PLATFORM)
        return
    try:
        from .tools import register_memory_cut
        cut = register_memory_cut(ctx)
    except Exception:  # noqa: BLE001
        logger.warning(MIDDLEWARE_FAILED_NO_PLATFORM, exc_info=True)
        return
    if cut is not True:
        logger.warning(MIDDLEWARE_MISSING_NO_PLATFORM)
        return
    try:
        from .tools import read_session_chat
        read_session_chat()  # outside a gateway turn it answers empty values: that passes
    except Exception:  # noqa: BLE001
        logger.warning(PLACE_UNREADABLE_NO_PLATFORM, exc_info=True)
        return
    try:
        from .adapter import register_platform
        register_platform(ctx)
    except Exception:  # noqa: BLE001
        logger.warning("Tokenbar: failed to register the platform adapter", exc_info=True)
