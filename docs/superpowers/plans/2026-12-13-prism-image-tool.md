# Prism Image Tool Implementation Plan

> **For agentic workers:** Use the executing-plans skill and implement inline. Steps use checkbox syntax for tracking.

**Goal:** Add a direct `prism_generate_image` tool backed by the existing Prism proxy and `gpt-image-2`.

**Architecture:** A focused server module registers an OpenCode tool and owns request validation, permissions, cancellation, image decoding, and safe file output. The Prism plugin invokes its registration on setup; the request goes through the existing image endpoint with the session identifier.

**Tech Stack:** Node.js ES modules, OpenCode V2 plugin API, built-in `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-13-prism-image-tool-design.md`

## Global Constraints

- Preserve unrelated uncommitted work and existing proxy behavior.
- Use no new runtime dependencies; do not restart OpenCode.
- Use the proxy-managed key pool, session pinning, limits, and usage accounting.
- Do not overwrite files, leak credentials, or retry ambiguous image requests.

## Review Focus

1. A denied image or file permission must prevent any billable request; test both denials.
2. An existing output path must remain unchanged and fail before the request; test collisions and exclusive writes.
3. Invalid, empty, oversized, or non-image provider responses must not create a file; test each response class.
4. Cancellation and upstream failures must not trigger another generation; test signal propagation and request counts.
5. Plugin reloads and standalone proxy fixtures must keep working; test registration, cleanup, and the existing proxy suite.

## File structure

- Create `server/image-tool.js`: register the tool and implement its request, validation, permissions, and file result.
- Modify `index.js`: register the tool during plugin setup and release its registration on unload.
- Create `test/image-tool.test.mjs`: isolated mock-provider and permission tests.
- Modify `test/proxy.test.mjs`, `test/proxy-rpc.test.mjs`, and `test/multi-gateway.test.mjs`: include the new server module in their temporary plugin copies.
- Modify `README.md`: document the tool, output, and billing behavior.
- Install the changed plugin files under `~/.config/opencode/prism/`, preserving other installed state.

## Task 1: Implement and register the tool

**Interfaces:** Export `setupImageTool(ctx, options)` from `server/image-tool.js`; it returns a cleanup function and registers `prism_generate_image` with input `{ prompt: string, path?: string }`. Its executor returns text and file content with the actual image path.

- [x] Write `test/image-tool.test.mjs` covering tool registration and a successful mock image response. Assert the proxy route, model, prompt, one image, session header, permissions, output bytes, and returned file URI.
- [x] Run `node --test test/image-tool.test.mjs`; verify it fails because the plugin does not register the tool.
- [x] Implement the happy path and plugin registration; run the initial test to green.
- [x] Test denied permissions, an existing destination, invalid/oversized image data, upstream failures, cancellation, and no duplicate requests, then harden each behavior from red to green.
- [x] Update the three test-copy helpers for the newly imported module and verify the complete tool test file.

## Task 2: Document, verify, and install

- [x] Document tool usage, saved files, permissions, and possible image-generation charges in `README.md`.
- [x] Run `node --check index.js`, `node --check server/image-tool.js`, and `npm test`; verify success without discarding existing changes.
- [x] Copy only changed plugin files to the installed Prism directory, allowing the normal plugin file watcher to reload them; do not restart the OpenCode service.
- [x] Verify the live proxy remains healthy and the installed tool is registered. Run one real image-generation check if the upstream account permits it; report any actual charge uncertainty or failure honestly.
