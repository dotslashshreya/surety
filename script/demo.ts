// The local demo in one command: a local Anvil chain, Surety deployed and seeded on it, and the dashboard open.
//
//   node script/demo.ts
//
// Needs Foundry (anvil, forge, cast), Python 3 and Node 22.18 or later. On Windows, Foundry runs inside WSL and this
// script calls it there. Ctrl+C stops everything it started.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const windows = process.platform === "win32";
const RPC = "http://127.0.0.1:8545";
const DASHBOARD = "http://localhost:5173/app"; // the vault; the landing page is at /
const started: ChildProcess[] = [];
let startedChain = false;
let stopping = false;

const say = (line = "") => console.log(line);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The repo's path as WSL sees it, on Windows. */
const wslRoot = windows
  ? spawnSync("wsl", ["-e", "wslpath", "-a", root.replaceAll("\\", "/")], { encoding: "utf8" }).stdout.trim()
  : "";

/**
 * Runs a shell command where Foundry lives: inside WSL on Windows, the normal shell elsewhere. Children never share
 * this terminal's input (WSL can leave it in a mode where Ctrl+C no longer stops anything); with `show`, their output
 * is relayed here.
 */
function foundry(command: string, show = true) {
  const script = `export PATH=$HOME/.foundry/bin:$PATH; cd '${windows ? wslRoot : root}' && ${command}`;
  const options = { stdio: ["ignore", show ? "pipe" : "ignore", show ? "pipe" : "ignore"] as const };
  const child = windows ? spawn("wsl", ["-e", "bash", "-lc", script], options) : spawn("bash", ["-lc", script], options);
  child.stdout?.pipe(process.stdout);
  child.stderr?.pipe(process.stderr);
  return child;
}

/** Ctrl+C or q stops the demo. Read as key presses, so it works whatever mode the terminal has been left in. */
function listenForQuit() {
  if (!process.stdin.isTTY) return;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (key: Buffer) => {
    if (key.includes(0x03) || key.includes(0x71) || key.includes(0x51)) quit();
  });
}

function quit() {
  say("\nStopping the demo.");
  stopAll();
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.exit(0);
}

function finished(child: ChildProcess): Promise<number> {
  return new Promise((done) => child.on("close", (code) => done(code ?? 1)));
}

async function chainId(): Promise<number | null> {
  try {
    const res = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(2000),
    });
    return Number((await res.json()).result);
  } catch {
    return null;
  }
}

async function dashboardUp(): Promise<boolean> {
  try {
    return (await fetch(DASHBOARD, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

async function waitFor(what: string, ready: () => Promise<boolean>, seconds: number) {
  for (let i = 0; i < seconds * 2; i++) {
    if (await ready()) return;
    await sleep(500);
  }
  throw new Error(`${what} didn't come up within ${seconds} s.`);
}

/** Stops whatever this script started. The chain is stopped only if this script started it. */
function stopAll() {
  stopping = true;
  for (const child of started) {
    if (child.exitCode !== null || child.pid === undefined) continue;
    if (windows) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    else child.kill("SIGTERM");
  }
  // On Windows, Anvil runs inside WSL, where killing wsl.exe doesn't always reach it.
  if (startedChain && windows) {
    spawnSync("wsl", ["-e", "bash", "-lc", "pkill -f '[a]nvil --port 8545' || true"], { stdio: "ignore" });
  }
}

function openBrowser(url: string) {
  const [cmd, args] = windows ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd as string, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

async function main() {
  say("Surety local demo");
  say();
  listenForQuit();

  // 0. Foundry and Python, where local.sh will run.
  const check = foundry("command -v anvil >/dev/null && command -v forge >/dev/null && command -v cast >/dev/null && command -v python3 >/dev/null", false);
  if ((await finished(check)) !== 0) {
    throw new Error(
      `Foundry (anvil, forge, cast) and Python 3 are needed${windows ? " inside WSL" : ""}. Install Foundry from https://book.getfoundry.sh/getting-started/installation`,
    );
  }

  // 1. A local chain: reuse an Anvil chain that is already running, otherwise start one.
  const existing = await chainId();
  if (existing === 31337) {
    say("==> Using the local Anvil chain already running on port 8545 (it keeps running when you quit).");
  } else if (existing !== null) {
    throw new Error(`Something other than a local Anvil chain (chain id ${existing}) is using port 8545. Stop it first.`);
  } else {
    say("==> Starting a local Anvil chain on port 8545");
    const anvil = foundry("exec anvil --port 8545 --silent", false);
    started.push(anvil);
    startedChain = true;
    anvil.on("close", (code) => {
      if (!stopping) {
        say(`\nThe local chain stopped (exit ${code}). Stopping the demo.`);
        stopAll();
        process.exit(1);
      }
    });
    await waitFor("The local chain", async () => (await chainId()) === 31337, 30);
  }

  // 2. Deploy and seed: tokens, faucet, hook and pool, $200k vault, both curators, first settlement.
  say("==> Deploying Surety and seeding the vault (the first run compiles the contracts: a few minutes)");
  if ((await finished(foundry("script/local.sh"))) !== 0) throw new Error("The deploy failed: see the output above.");

  // 3. The dashboard.
  if (await dashboardUp()) {
    say("==> The dashboard is already running at " + DASHBOARD);
  } else {
    const frontend = join(root, "frontend");
    if (!existsSync(join(frontend, "node_modules"))) {
      say("==> Installing the dashboard's packages (first run only)");
      const install = spawn("npm ci", { cwd: frontend, stdio: ["ignore", "pipe", "pipe"], shell: true });
      install.stdout?.pipe(process.stdout);
      install.stderr?.pipe(process.stderr);
      if ((await finished(install)) !== 0) throw new Error("npm ci failed in frontend/.");
    }
    say("==> Starting the dashboard");
    const dev = spawn("npm run dev -- --port 5173 --strictPort", { cwd: frontend, stdio: "ignore", shell: true });
    started.push(dev);
    await waitFor("The dashboard", dashboardUp, 90);
  }

  // 4. Open it and say what to click.
  say("==> Opening " + DASHBOARD);
  openBrowser(DASHBOARD);
  say();
  say("Ready. In the dashboard's Demo controls:");
  say("  1. Price shock (−15%)  mETH falls 15% and holds. The breaker freezes Reckless: its liquidity leaves the pool.");
  say("  2. End epoch           The epoch is scored: both curators are slashed, Reckless far more, and capital");
  say("                         moves to Careful. The event log shows each step in dollars.");
  say("  Reset                  Back to the start, to record again.");
  say();
  say("Press Ctrl+C (or q) here to stop the demo.");
  listenForQuit(); // again: a child may have changed the terminal's mode while starting
  await new Promise(() => {}); // keep running until Ctrl+C
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, quit);

main().catch((error) => {
  console.error(`\n${error instanceof Error ? error.message : error}`);
  stopAll();
  process.exit(1);
});
