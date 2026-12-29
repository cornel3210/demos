import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { HttpError } from "./http";

async function browserExecutable() {
  const configured = process.env.HOMEATLAS_IMPORT_BROWSER_EXECUTABLE;
  if (configured) { await access(configured); return configured; }
  const channel = process.env.HOMEATLAS_IMPORT_BROWSER_CHANNEL ?? (process.platform === "win32" ? "chrome" : "chromium");
  if (!["chrome", "msedge", "chromium"].includes(channel))
    throw new HttpError(503, "Invalid import browser configuration. Choose msedge, chrome or chromium.");
  if (channel === "chromium") return chromium.executablePath();
  const application = channel === "chrome" ? "Google Chrome" : "Microsoft Edge";
  const relative = channel === "chrome" ? ["Google", "Chrome", "Application", "chrome.exe"] : ["Microsoft", "Edge", "Application", "msedge.exe"];
  const candidates = process.platform === "win32"
    ? [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
      .filter((root): root is string => !!root).map(root => join(root, ...relative))
    : process.platform === "darwin" ? [join("/Applications", `${application}.app`, "Contents", "MacOS", application)]
      : (channel === "chrome" ? ["google-chrome", "google-chrome-stable"] : ["microsoft-edge", "microsoft-edge-stable"])
        .map(name => join("/usr", "bin", name));
  for (const candidate of candidates) {
    try { await access(candidate); return candidate; }
    catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
  }
  throw new HttpError(503, "The installed import browser was not found. Configure HOMEATLAS_IMPORT_BROWSER_EXECUTABLE with its executable path.");
}

async function availablePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Unable to allocate a local browser control port.");
  }
  await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); });
  return address.port;
}

function browserEndpoint(child: ChildProcess, port: number) {
  return new Promise<string>((resolve, reject) => {
    let output = "";
    const cleanup = () => {
      clearTimeout(timer);
      child.off("error", failed); child.off("exit", exited);
      child.stderr?.off("data", data); child.stderr?.resume();
    };
    const failed = (error: Error) => { cleanup(); reject(error); };
    const exited = () => failed(new Error("The browser exited before control was ready. Close any other window using this import profile and try again."));
    const data = (bytes: Buffer) => {
      output = (output + bytes.toString("utf8")).slice(-16384);
      const endpoint = output.match(new RegExp(`DevTools listening on (ws://127\\.0\\.0\\.1:${port}/devtools/browser/[a-zA-Z0-9-]+)`))?.[1];
      if (endpoint) { cleanup(); resolve(endpoint); }
    };
    const timer = setTimeout(() => failed(new Error("The browser control did not become ready within 30 seconds.")), 30000);
    child.once("error", failed); child.once("exit", exited); child.stderr?.on("data", data);
  });
}

async function exitedWithin(child: ChildProcess, milliseconds: number) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return true;
  return new Promise<boolean>(resolve => {
    const finish = () => { clearTimeout(timer); child.off("exit", finish); resolve(true); };
    const timer = setTimeout(() => { child.off("exit", finish); resolve(false); }, milliseconds);
    child.once("exit", finish);
  });
}

async function stopChild(child: ChildProcess, graceful = false) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (graceful && await exitedWithin(child, 5000)) return;
  if (!child.kill() && child.exitCode === null && child.signalCode === null)
    throw new Error("Unable to stop the owned import browser process.");
  if (!await exitedWithin(child, 5000)) throw new Error("The owned import browser did not exit after being closed.");
}

export async function launchOrdinaryImportBrowser(owner: string, profileRoot?: string) {
  const executable = await browserExecutable();
  const profile = join(/* turbopackIgnore: true */ resolve(/* turbopackIgnore: true */ profileRoot ?? process.env.HOMEATLAS_IMPORT_BROWSER_PROFILE_DIR ??
    join(process.cwd(), "data", "import-browser-profiles")), createHash("sha256").update(owner).digest("hex"));
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const port = await availablePort();
  const child = spawn(/* turbopackIgnore: true */ executable, [
    `--user-data-dir=${profile}`, "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`,
    "--no-first-run", "--no-default-browser-check", "--new-window", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: false });
  let browser: Browser | undefined;
  try {
    const endpoint = await browserEndpoint(child, port);
    browser = await chromium.connectOverCDP(endpoint, { timeout: 30000 });
    const context = browser.contexts()[0];
    if (!context) throw new Error("The ordinary browser did not expose its default browsing context.");
    const connection = browser;
    return {
      browser: connection, context,
      close: async () => {
        try {
          if (connection.isConnected()) {
            const session = await connection.newBrowserCDPSession();
            await session.send("Browser.close");
          }
        } catch (error) {
          if (connection.isConnected()) {
            console.error("Ordinary import browser shutdown failed; stopping its owned process", error);
          }
        } finally { await stopChild(child, true); }
      },
    };
  } catch (error) {
    await browser?.close();
    await stopChild(child);
    throw error;
  }
}
