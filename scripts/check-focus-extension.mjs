import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const extensionDir = join(root, "FocusTabGroups");

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(`Invalid JSON in ${relative(root, path)}: ${error.message}`);
  }
}

function requireFile(baseDir, path, label) {
  if (!path) return;
  const fullPath = join(baseDir, path);
  if (!existsSync(fullPath)) {
    fail(`${label} points to a missing file: ${relative(root, fullPath)}`);
  }
}

function validateManifest(manifestPath) {
  const manifest = readJson(manifestPath);
  const manifestDir = dirname(manifestPath);
  const requiredManifestFields = ["manifest_version", "name", "version", "background", "permissions"];
  for (const field of requiredManifestFields) {
    if (!Object.prototype.hasOwnProperty.call(manifest, field)) {
      fail(`${relative(root, manifestPath)} is missing required field: ${field}`);
    }
  }

  requireFile(manifestDir, manifest.background?.service_worker, `${relative(root, manifestPath)} background.service_worker`);
  requireFile(manifestDir, manifest.options_page, `${relative(root, manifestPath)} options_page`);
  requireFile(manifestDir, manifest.action?.default_popup, `${relative(root, manifestPath)} action.default_popup`);

  for (const [size, iconPath] of Object.entries(manifest.icons || {})) {
    requireFile(manifestDir, iconPath, `${relative(root, manifestPath)} icons.${size}`);
  }
  for (const [size, iconPath] of Object.entries(manifest.action?.default_icon || {})) {
    requireFile(manifestDir, iconPath, `${relative(root, manifestPath)} action.default_icon.${size}`);
  }

  return manifest;
}

function walkJsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      files.push(...walkJsFiles(fullPath));
    } else if (entry.endsWith(".js") && !fullPath.endsWith(join("lib", "web-llm.js"))) {
      files.push(fullPath);
    }
  }
  return files;
}

validateManifest(join(root, "manifest.json"));
validateManifest(join(extensionDir, "manifest.json"));

const jsFiles = walkJsFiles(extensionDir);
for (const file of jsFiles) {
  const result = spawnSync(process.execPath, ["--check", file], { stdio: "inherit" });
  if (result.status !== 0) {
    fail(`Syntax check failed for ${relative(root, file)}`);
  }
}

console.log(`Root and FocusTabGroups manifests ok; checked ${jsFiles.length} JavaScript files.`);
