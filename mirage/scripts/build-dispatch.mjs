// Build a native worker in a separate, locked environment. Never use the user's Dispatch installation.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const project = join(root, "scripts", "dispatch-build");
const out = join(root, "output", "dispatch-build");
const certHook = join(project, "rthook_certs.py");
const py = join(project, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
mkdirSync(out, { recursive: true });
const options = {cwd: out, stdio: "inherit"};
execFileSync("uv", ["sync", "--locked", "--project", project, "--python", "3.11",
  "--refresh-package", "agent-dispatch", "--reinstall-package", "agent-dispatch"], options);
execFileSync(py, ["-I", "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir",
  "--paths", resolve(root, "../src"), "--name", "mirage-dispatch", "--copy-metadata", "agent-dispatch", "--specpath", out,
  "--runtime-hook", certHook,
  "--collect-data", "agent_dispatch", "--collect-submodules", "agent_dispatch",
  "--collect-data", "certifi",
  "--copy-metadata", "mcp", "--hidden-import", "anyio._backends._asyncio",
  "--distpath", join(out, "dist"), "--workpath", join(out, "work"),
  resolve(root, "../integrations/mirage_worker.py")], options);
// uv's direct_url.json points back to the developer checkout. importlib.metadata
// only needs METADATA for version lookup, not the local installer receipts.
const runtime = join(out, "dist", "mirage-dispatch", "_internal");
const info = readdirSync(runtime).find(name => /^agent_dispatch-.+\.dist-info$/.test(name));
if (!info || !existsSync(join(runtime, info, "METADATA"))) throw Error("Dispatch version metadata missing");
for (const file of readdirSync(join(runtime, info))) {
  if (file !== "METADATA" && file !== "licenses") rmSync(join(runtime, info, file), {recursive:true});
}
const license = execFileSync(py, ["-I","-c",
  "import pathlib, sys, sysconfig; print(next((p for p in (pathlib.Path(sysconfig.get_path('stdlib')) / 'LICENSE.txt', pathlib.Path(sys.base_prefix) / 'LICENSE.txt', pathlib.Path(sys.base_prefix) / 'LICENSE') if p.is_file()), ''))"
], {encoding: "utf8"}).trim();
if (!license || !existsSync(license)) throw Error("Python license not found");
copyFileSync(license, join(out, "dist", "mirage-dispatch", "PYTHON-LICENSE.txt"));
const spec = readFileSync(join(out, "mirage-dispatch.spec"), "utf8");
if (!/runtime_hooks=\[[^\]]*rthook_certs\.py/.test(spec)) {
  throw Error("Certificate runtime hook missing from build spec");
}
const sourceCert = execFileSync(py, ["-I", "-c", "import certifi; print(certifi.where())"], {encoding: "utf8"}).trim();
const bundledCert = join(runtime, "certifi", "cacert.pem");
if (!existsSync(sourceCert) || !existsSync(bundledCert) ||
    !readFileSync(sourceCert).equals(readFileSync(bundledCert))) {
  throw Error("Bundled certifi CA certificate bundle missing or out of date");
}

// Exercise the frozen transport with the locked SDK before distributing it.
// Unset certificate overrides so the bundled macOS runtime hook is exercised.
const worker = join(out, "dist", "mirage-dispatch", process.platform === "win32" ? "mirage-dispatch.exe" : "mirage-dispatch");
const smokeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !["SSL_CERT_FILE", "SSL_CERT_DIR"].includes(key.toUpperCase())));
execFileSync(py, ["-I", join(project, "smoke_mcp.py"), worker], {...options, env: smokeEnv});

// Ship the matching independent CLI as a wheel, so an install never needs a source checkout.
// Build outside the installed tree and only stage the wheel matching the worker's metadata.
const wheelDir = join(out, "wheels");
execFileSync("uv", ["build", "--wheel", "--python", "3.11", "--out-dir", wheelDir, resolve(root, "..")], options);
const wheel = info.replace(/\.dist-info$/, "-py3-none-any.whl");
copyFileSync(join(wheelDir, wheel), join(out, "dist", "mirage-dispatch", wheel));
