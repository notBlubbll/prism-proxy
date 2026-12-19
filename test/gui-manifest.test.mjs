// Desktop only loads a tab when the package's `./gui-experimental` entry points
// at a plugin.toml, and it reads just a few file kinds from that folder. These
// checks keep the package loadable by the real app.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const GUI_DIR = fileURLToPath(new URL("../gui", import.meta.url));
const toml = () => readFileSync(path.join(GUI_DIR, "plugin.toml"), "utf8");

test("the tab is declared in Desktop's plugin format", () => {
  const manifest = toml();
  assert.match(manifest, /^id = "prism"$/m, "the tab shares the package's plugin id");
  assert.match(manifest, /^entry = "init\.js"$/m);
  const contract = manifest.match(/^contract = "(\d+)\.(\d+)"$/m);
  assert.ok(contract, "a contract version is declared");
  assert.ok(Number(contract[1]) === 1 && Number(contract[2]) <= 15, `contract ${contract[0]} is one the built-in Context plugin already targets`);
  const capabilities = manifest.match(/^capabilities = \[(.*)\]$/m);
  assert.deepEqual(capabilities ? capabilities[1].split(",").map((s) => s.trim().replace(/"/g, "")).filter(Boolean) : [], ["server-rpc"], "the tab asks only for the proxy RPC");
});

test("the package points Desktop at the manifest and ships the folder", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.exports["./gui-experimental"], "./gui/plugin.toml");
  assert.ok(pkg.files.includes("gui"), "gui/ is part of the published files");
  assert.equal(pkg.exports["."], "./index.js", "the server entry is untouched");
});

test("every file in gui/ is one Desktop reads, small, CommonJS and ES2021", () => {
  const files = readdirSync(GUI_DIR);
  assert.ok(files.includes("plugin.toml") && files.includes("init.js"));
  for (const name of files) {
    assert.match(name, /\.(js|json|toml)$/, `${name} has an extension Desktop loads`);
    const file = path.join(GUI_DIR, name);
    assert.ok(statSync(file).isFile(), `${name} is a file`);
    assert.ok(statSync(file).size < 2 * 1024 * 1024, `${name} is under 2 MiB`);
    if (!name.endsWith(".js")) continue;
    const source = readFileSync(file, "utf8");
    assert.ok(!/^\s*(import|export)\s/m.test(source), `${name} is CommonJS (no import/export statements)`);
    assert.ok(/module\.exports/.test(source), `${name} exports through module.exports`);
    assert.ok(!/^\s*static\s*\{/m.test(source) && !/this\.#[a-z]|#[a-z_$][\w$]*\s*(=|\(|;)/m.test(source), `${name} avoids ES2022 class syntax`);
  }
});
