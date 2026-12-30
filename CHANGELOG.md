# Changelog

All notable changes to this project will be documented in this file.

## [0.0.0] - Unreleased

### Added

- Initial MSProspector MCP server (stateless REST connector).
- Read-only tools: `msprospector_list_signals`, `msprospector_get_signal`, `msprospector_list_territories`, `msprospector_get_summary`, `msprospector_get_status`.
- Fail-closed Streamable HTTP at `/mcp` with `CONDUIT_S2S_SECRET` / `X-Gateway-S2S` and per-request `X-MSProspector-API-Key` isolation.
- Docker image, CI, and semantic-release publishing to `ghcr.io/wyre-ai/msprospector-mcp`.
