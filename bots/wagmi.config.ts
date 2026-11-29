// Generates src/generated.ts (contract ABIs) from the Foundry build output. Run `forge build` first, then
// `npm run generate`. It only reads out/, so it doesn't need forge on this machine.
import { defineConfig } from "@wagmi/cli";
import { foundry } from "@wagmi/cli/plugins";

export default defineConfig({
  out: "src/generated.ts",
  plugins: [
    foundry({
      project: "..",
      forge: { build: false, clean: false, rebuild: false },
      include: [
        "SuretyHook.sol/SuretyHook.json",
        "SuretyShares.sol/SuretyShares.json",
        "Faucet.sol/Faucet.json",
        "MockToken.sol/MockToken.json",
      ],
    }),
  ],
});
