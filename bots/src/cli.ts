// npm run careful | reckless | keeper | market | shock   (options after --, e.g. `npm run shock -- --pct -20`)
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import { loadAccount } from "./accounts.ts";
import { curatorBot, DEFAULT_HALF_WIDTH, keeperStep, marketBot, shock, type StepResult } from "./bots.ts";
import { connect } from "./chain.ts";

const BOTS = ["careful", "reckless", "keeper", "market", "shock"];
const USAGE = `Usage: node src/cli.ts <bot> [options]
  careful    wide range, re-centred when the price drifts     [--half-width 3000]
  reckless   narrow range, set once after each settlement     [--half-width 300]
  keeper     calls settle() when an epoch is due
  market     random swaps for volume                          [--min 50 --max 500 --target <price>]
  shock      one scripted price move                          [--pct -15]
Options: --once (one step, then exit), --interval <seconds>. Set RPC_URL for a chain other than local Anvil.`;

// parseArgs reads the "-15" in "--pct -15" as another option, so join the two first.
const argv = process.argv.slice(2);
const pct = argv.indexOf("--pct");
if (pct >= 0 && argv[pct + 1] !== undefined) argv.splice(pct, 2, `--pct=${argv[pct + 1]}`);

const { values, positionals } = parseArgs({
  args: argv,
  allowPositionals: true,
  options: {
    once: { type: "boolean", default: false },
    interval: { type: "string" },
    "half-width": { type: "string" },
    min: { type: "string", default: "50" },
    max: { type: "string", default: "500" },
    target: { type: "string" },
    pct: { type: "string", default: "-15" },
  },
});

function number(name: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number, got "${raw}"`);
  return n;
}

function log(bot: string, message: string) {
  console.log(`${new Date().toTimeString().slice(0, 8)}  ${bot.padEnd(8)}  ${message}`);
}

async function loop(bot: string, seconds: number, step: () => Promise<StepResult>) {
  let lastWait = "";
  for (;;) {
    try {
      const { acted, message } = await step();
      // Print every action, and each new reason for waiting once (ignoring countdown numbers).
      const reason = message.replace(/\d+/g, "#");
      if (acted || values.once || reason !== lastWait) log(bot, message);
      lastWait = acted ? "" : reason;
    } catch (error) {
      if (values.once) throw error;
      log(bot, `error: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
    if (values.once) return;
    await sleep(seconds * 1000);
  }
}

async function main() {
  const bot = positionals[0] ?? "";
  if (!BOTS.includes(bot)) {
    console.log(USAGE);
    process.exitCode = 1;
    return;
  }
  const interval = (fallback: number) => (values.interval ? number("interval", values.interval) : fallback);
  const ctx = await connect();
  const chainId = ctx.deployment.chainId;

  if (bot === "careful" || bot === "reckless") {
    const halfWidth = values["half-width"] ? number("half-width", values["half-width"]) : DEFAULT_HALF_WIDTH[bot];
    if (halfWidth < 300 || halfWidth % ctx.poolKey.tickSpacing !== 0) {
      throw new Error("--half-width must be at least 300 and a multiple of the tick spacing (60).");
    }
    const account = await loadAccount(bot, chainId);
    await loop(bot, interval(15), curatorBot(ctx, account, bot, halfWidth));
  } else if (bot === "keeper") {
    const account = await loadAccount("keeper", chainId);
    await loop(bot, interval(10), () => keeperStep(ctx, account));
  } else if (bot === "market") {
    const options = {
      minUsd: number("min", values.min),
      maxUsd: number("max", values.max),
      target: values.target ? number("target", values.target) : undefined,
    };
    const account = await loadAccount("deployer", chainId);
    await loop(bot, interval(12), marketBot(ctx, account, options));
  } else {
    const percent = number("pct", values.pct);
    if (percent === 0 || percent <= -60 || percent >= 100) throw new Error("--pct must be between -60 and 100, not 0.");
    const account = await loadAccount("deployer", chainId);
    log("shock", (await shock(ctx, account, percent)).message);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
