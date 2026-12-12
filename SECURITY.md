# Security policy

Please do not open a public issue for a security vulnerability. Use GitHub's private vulnerability reporting instead: **Security** tab → **Report a vulnerability** ([direct link](https://github.com/bluet/tokenbar-plugins/security/advisories/new)).

## Scope

- In scope: the plugins and shared client code in this repository (`packages/claude-plugin`, `packages/openclaw-plugin`, `packages/hermes-plugin`, `packages/receive-core`), including credential storage, admission/approval gates, prompt-injection boundaries, and prebuilt `dist/` bundles.
- Out of scope: the Tokenbar service itself (`tokenbar.me`). If unsure, report here and we will route it.

Only the latest commit on `main` is supported.
