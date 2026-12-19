# Prism image-generation tool

## Intent

Make image generation available to OpenCode agents as the direct tool `prism_generate_image`. The tool uses `prism/gpt-image-2` through the existing Prism proxy, so its key pool, per-session pinning, rate limits, and usage accounting continue to apply.

## Behavior

- Accept a required image prompt and an optional destination path. Generate one image only when requested.
- Save the image to a unique temporary file by default, or to the requested destination without overwriting an existing file. Return a usable file path and an image attachment.
- Respect OpenCode's image-generation and file permissions, propagate cancellation, and report errors without inventing a result or retrying an ambiguous generation.
- Do not change the default image model, existing tools, or unrelated provider settings. Image editing is outside this change.
- Test with mock responses first. A single live generation test may incur a charge.

## Approach

Register an executable OpenCode server tool in the Prism plugin and call the proxy's existing `/v1/images/generations` route with model `gpt-image-2`. This provides the requested tool name and executor while keeping provider credentials inside the proxy. Merely changing the built-in image tool's default would not add the requested tool; injecting a tool definition into provider traffic would not give OpenCode an executor and would be brittle across protocols.

## Constraints

Preserve all existing uncommitted work, avoid new runtime dependencies, and do not restart the OpenCode service. Never expose API keys or image bytes in logs. Treat model output and optional paths as untrusted and do not automatically repeat a generation after a potentially billable failure.
