"""Shared test helpers: the plugin loaded as Hermes loads it, its modules, and fixed addresses."""

from __future__ import annotations

import importlib
import importlib.util
import sys
import types
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parents[1]
PKG = "hermes_plugins.tokenbar_test"


def _load_plugin():
    if PKG in sys.modules:
        return sys.modules[PKG]
    if "hermes_plugins" not in sys.modules:
        ns = types.ModuleType("hermes_plugins")
        ns.__path__ = []  # type: ignore[attr-defined]
        sys.modules["hermes_plugins"] = ns
    spec = importlib.util.spec_from_file_location(PKG, PLUGIN_DIR / "__init__.py",
                                                  submodule_search_locations=[str(PLUGIN_DIR)])
    mod = importlib.util.module_from_spec(spec)
    sys.modules[PKG] = mod
    spec.loader.exec_module(mod)
    return mod


plugin = _load_plugin()
import hermes_plugins.tokenbar_test.receive as receive_mod  # noqa: E402
import hermes_plugins.tokenbar_test.text as text_mod  # noqa: E402
import hermes_plugins.tokenbar_test.tools as tools_mod  # noqa: E402



class _RegistryCtx:
    """Registers the platform in Hermes' real registry, as the plugin loader does before any adapter is built."""

    def register_platform(self, **kw) -> None:
        from gateway.platform_registry import PlatformEntry, platform_registry
        platform_registry.register(PlatformEntry(**kw, source="plugin"))


def __getattr__(name):
    # The receive and tool contracts can run without a gateway. Adapter tests load its real registry on demand.
    if name != "adapter_mod":
        raise AttributeError(name)
    adapter = importlib.import_module(f"{PKG}.adapter")
    adapter.register_platform(_RegistryCtx())
    globals()[name] = adapter
    return adapter


def host_tools():
    """The host's own ``tools`` package, whatever test ran first. It sits beside the host's ``gateway`` package; that
    directory is put first on sys.path for this one import only and sys.path is then as it was, so nothing else any test
    imports resolves differently. ``tools`` in sys.modules is then the host's package, as after any test that imported it
    (this plugin's modules load as ``hermes_plugins.tokenbar_test.*`` and never as ``tools``)."""
    import gateway
    loaded = sys.modules.get("tools")
    if loaded is None:
        saved = list(sys.path)
        sys.path.insert(0, str(Path(next(iter(gateway.__path__))).resolve().parent))
        try:
            loaded = importlib.import_module("tools")
        finally:
            sys.path[:] = saved
    assert hasattr(loaded, "__path__"), "tools is the host's package, not this plugin's tools.py"
    return loaded


PEER = "bold-eagle-7@tokenbar.me"
STRANGER = "stranger-cat-1@tokenbar.me"

__all__ = ["plugin", "adapter_mod", "receive_mod", "text_mod", "tools_mod", "PEER", "STRANGER", "PLUGIN_DIR",
           "host_tools"]
