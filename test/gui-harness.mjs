// Loads the Desktop tab's CommonJS modules in Node for testing.
//
// The repo is an ES module package ("type": "module"), while Desktop loads the
// plugin's `.js` files as CommonJS. To exercise the real files the same way the
// host does, `gui/` is copied once per test process into a temporary folder
// marked CommonJS, with stand-in `@opencode/ui` and `@opencode/plugin` packages
// beside it. (The stand-ins live in here as text: a `.js` file under `test/`
// would itself be picked up and run as a test by `node --test`.)
import { cp, mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const GUI_DIR = path.join(here, "..", "gui");

// Stand-in for the host's `@opencode/ui`: records every node a plugin builds so
// tests can walk the tree. Mirrors the real call shapes:
//   container(props, children) | container(style, props, children)
//   text(content, props) | icon(name, props) | leaf(props)
const UI_STUB = `
const state = { nodes: [] };
const isProps = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function make(kind, opts) {
  return function build() {
    const args = Array.prototype.slice.call(arguments);
    let text;
    const props = {};
    let children = [];
    for (const a of args) {
      if (Array.isArray(a)) children = a;
      else if (isProps(a)) Object.assign(props, a);
      else if (opts.content && text === undefined) text = a;
    }
    const node = { kind, content: text, props, children };
    state.nodes.push(node);
    return node;
  };
}
const leaf = (kind) => make(kind, {});
const withText = (kind) => make(kind, { content: true });
const ui = {
  state,
  box: leaf("box"), row: leaf("row"), col: leaf("col"), frame: leaf("frame"),
  spacer: leaf("spacer"), divider: leaf("divider"),
  text: withText("text"), icon: withText("icon"), shimmer: withText("shimmer"),
  rich: leaf("rich"), image: leaf("image"), metric: leaf("metric"),
  button: leaf("button"), iconButton: leaf("iconButton"), badge: leaf("badge"), pill: leaf("pill"),
  progressCircle: leaf("progressCircle"), progressBar: leaf("progressBar"),
  tooltip: leaf("tooltip"), tabs: leaf("tabs"), segmented: leaf("segmented"),
};
ui.hex = (value) => value;
module.exports = ui;
`;

// Stand-in for the host's `@opencode/plugin`: returns the definition callbacks
// unchanged so a test can invoke them with its own fake context.
const PLUGIN_STUB = `
module.exports = {
  defineWindow: (fn) => fn,
  defineApp: (fn) => fn,
  Rpc: { define: (def) => def },
};
`;

const STUBS = { ui: UI_STUB, plugin: PLUGIN_STUB };

let rootPromise = null;
export function guiRoot() {
  if (!rootPromise) {
    rootPromise = (async () => {
      const root = await mkdtemp(path.join(tmpdir(), "prism-gui-"));
      await cp(GUI_DIR, root, { recursive: true });
      await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "commonjs" }));
      for (const [name, source] of Object.entries(STUBS)) {
        const dir = path.join(root, "node_modules", "@opencode", name);
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: `@opencode/${name}`, main: "index.js" }));
        await writeFile(path.join(dir, "index.js"), source);
      }
      return root;
    })().catch((err) => {
      rootPromise = null;
      throw err;
    });
  }
  return rootPromise;
}

/** Requires one of the plugin's modules, as the host would, by path relative to `gui/`. */
export async function loadGui(rel) {
  const root = await guiRoot();
  const file = path.join(root, rel);
  const exists = await stat(file).then(() => true, () => false);
  if (!exists) throw new Error(`gui/${rel} does not exist yet`);
  const require = createRequire(path.join(root, "package.json"));
  return require(file);
}

/** The stand-in the copied plugin modules resolve for `@opencode/<name>`. */
export async function loadStub(name) {
  const root = await guiRoot();
  const require = createRequire(path.join(root, "package.json"));
  return require(`@opencode/${name}`);
}
