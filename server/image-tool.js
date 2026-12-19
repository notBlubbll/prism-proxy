import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const MODEL = "gpt-image-2";
const MODEL_REF = `prism/${MODEL}`;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_BASE64_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_RESPONSE_BYTES = MAX_BASE64_BYTES + 64 * 1024;

// Old tool results stored file: URIs, which OpenCode cannot send to a model.
// Keep the saved-path text, but omit those attachments from outgoing context.
function omitLegacyLocalImages(event) {
  for (const message of event?.messages || []) {
    if (message?.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== "tool-result" || part.name !== "prism_generate_image" ||
          part.result?.type !== "content" || !Array.isArray(part.result.value)) continue;
      const value = part.result.value;
      const kept = value.filter(item => !(item?.type === "file" && typeof item.uri === "string" && /^\s*file:/i.test(item.uri)));
      if (kept.length === value.length) continue;
      part.result.value = kept.length ? kept : [{ type: "text", text: "The previously generated image was saved locally; its old attachment cannot be sent to the model." }];
    }
  }
}

function validPng(bytes) {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let offset = 8;
  let hasImageData = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const end = offset + length + 12;
    if (end > bytes.length) return false;
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13 || !bytes.readUInt32BE(offset + 8) || !bytes.readUInt32BE(offset + 12)) return false;
    } else if (type === "IHDR") return false;
    if (type === "IDAT" && length) hasImageData = true;
    if (type === "IEND") return length === 0 && hasImageData && end === bytes.length;
    offset = end;
  }
  return false;
}

async function readImageResponse(response) {
  const length = Number(response.headers.get("content-length"));
  if (length > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new Error("Prism image response is too large");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw new Error("Prism image response is too large");
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks, size).toString("utf8")); }
  catch { throw new Error("Prism returned an invalid image response"); }
  const encoded = data?.data?.[0]?.b64_json;
  if (typeof encoded !== "string" || !encoded) throw new Error("Prism returned no image data");
  if (encoded.length > MAX_BASE64_BYTES) throw new Error("Prism image data is too large");
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new Error("Prism returned invalid base64 image data");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("Prism image data is too large");
  if (!validPng(bytes)) throw new Error("Prism returned an invalid PNG image");
  return bytes;
}

export async function setupImageTool(ctx, options = {}) {
  if (typeof ctx?.tool?.transform !== "function") return () => {};
  const base = ctx.options?.usageEndpoint || `http://127.0.0.1:${options.port || 17334}/usage`;
  const endpoint = new URL("/v1/images/generations", base);
  const registration = await ctx.tool.transform(editor => {
    editor.add({
      name: "prism_generate_image",
      description: "Generate one image with Prism GPT Image 2. Only use this when the user asks for an image. Image generation may be billed.",
      input: {
        type: "object",
        properties: {
          prompt: { type: "string", minLength: 1, description: "Describe the image to generate." },
          path: { type: "string", minLength: 1, description: "Optional destination path for the PNG." },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      options: { codemode: false },
      async execute(input, context) {
        context.signal?.throwIfAborted();
        if (typeof input?.prompt !== "string" || !input.prompt.trim()) throw new Error("An image prompt is required");
        if (Object.hasOwn(input, "path") && (typeof input.path !== "string" || !input.path.trim())) {
          throw new Error("Destination path must be a non-empty string");
        }
        const explicitPath = typeof input.path === "string" && input.path.length > 0;
        let destination = explicitPath
          ? path.resolve(ctx.location.directory, input.path)
          : path.join(tmpdir(), "opencode", `prism-image-${randomUUID()}.png`);
        if (path.extname(destination).toLowerCase() !== ".png") {
          const ext = path.extname(destination);
          destination = `${ext ? destination.slice(0, -ext.length) : destination}.png`;
        }
        const permission = {
          sessionID: context.sessionID,
          agent: context.agent,
          source: { type: "tool", messageID: context.messageID, id: context.id },
        };
        await ctx.permission.assert({ ...permission, action: "generate_image", resources: [MODEL_REF], save: [MODEL_REF] });
        context.signal?.throwIfAborted();
        if (explicitPath) {
          const root = await realpath(ctx.location.directory);
          const parentPath = await realpath(path.dirname(destination));
          const relative = path.relative(root, parentPath);
          if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            const boundary = path.join(parentPath, "*");
            await ctx.permission.assert({ ...permission, action: "external_directory", resources: [boundary], save: [boundary] });
            context.signal?.throwIfAborted();
          }
          destination = path.join(parentPath, path.basename(destination));
          await ctx.permission.assert({ ...permission, action: "edit", resources: [destination], save: [destination] });
          context.signal?.throwIfAborted();
          const parent = await stat(path.dirname(destination));
          if (!parent.isDirectory()) throw new Error(`Output directory is not a directory: ${path.dirname(destination)}`);
        } else {
          await mkdir(path.dirname(destination), { recursive: true });
        }
        try {
          await lstat(destination);
          throw new Error(`Destination already exists: ${destination}`);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        const headers = { "content-type": "application/json", "x-opencode-session-id": context.sessionID };
        let apiKey;
        try {
          const result = await ctx.provider?.get?.({ providerID: "prism" });
          apiKey = (result?.data ?? result)?.settings?.apiKey;
        } catch {}
        if (typeof apiKey !== "string" || !apiKey.trim()) apiKey = process.env.PRISM_API_KEY;
        if (typeof apiKey === "string" && apiKey.trim()) headers.authorization = `Bearer ${apiKey.trim()}`;
        const signal = context.signal
          ? AbortSignal.any([context.signal, AbortSignal.timeout(300000)])
          : AbortSignal.timeout(300000);
        const response = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({ model: MODEL, prompt: input.prompt, n: 1 }),
          redirect: "error",
          signal,
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`Prism image generation returned HTTP ${response.status}`);
        }
        const bytes = await readImageResponse(response);
        signal.throwIfAborted();
        await writeFile(destination, bytes, { flag: "wx" });
        return { content: [
          { type: "text", text: `Image saved to ${destination}` },
          { type: "file", uri: `data:image/png;base64,${bytes.toString("base64")}`, mime: "image/png", name: path.basename(destination) },
        ] };
      },
    });
  });
  const hooks = [];
  if (typeof ctx.session?.hook === "function") {
    try {
      for (const kind of ["context", "compaction", "generate"]) {
        const hook = await ctx.session.hook(kind, omitLegacyLocalImages);
        if (hook) hooks.push(hook);
      }
    } catch (error) {
      await registration?.dispose?.();
      for (const hook of hooks) await hook.dispose?.();
      throw error;
    }
  }
  return async () => {
    await registration?.dispose?.();
    for (const hook of hooks) await hook.dispose?.();
  };
}
