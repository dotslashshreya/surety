// Which chain the dashboard reads, and where the contracts are.
import { connectorsForWallets } from "@rainbow-me/rainbowkit";
import { injectedWallet, walletConnectWallet } from "@rainbow-me/rainbowkit/wallets";
import { defineChain, type Address, type Chain } from "viem";
import { unichainSepolia } from "viem/chains";
import { createConfig, http } from "wagmi";
import { mock } from "wagmi/connectors";

export interface Deployment {
  chainId: number;
  startBlock: number;
  hook: Address;
  poolManager: Address;
  swapRouter: Address;
  faucet: Address;
  meth: Address;
  musdc: Address;
  shares: Address;
  suretyMath: Address;
  deployer: Address;
  careful: Address;
  reckless: Address;
  methIsToken0: boolean;
  /** Local only: the Anvil snapshot the demo's Reset returns to, and when it was taken. */
  snapshot?: string;
  deployedAt?: number;
}

// Written by script/DeploySurety.s.sol. The local file exists only after script/local.sh has run.
const files = import.meta.glob<Deployment>("../../../deployments/*.json", { eager: true, import: "default" });

const anvil = defineChain({
  id: 31337,
  name: "Local Anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
});

const chainId = Number(import.meta.env.VITE_CHAIN_ID ?? (import.meta.env.DEV ? anvil.id : unichainSepolia.id));
export const chain: Chain = chainId === anvil.id ? anvil : unichainSepolia;
export const isLocal = chain.id === anvil.id;
export const rpcUrl: string = import.meta.env.VITE_RPC_URL ?? chain.rpcUrls.default.http[0];
export const deployment = Object.values(files).find((d) => d.chainId === chain.id);

/** Anvil accounts the local demo uses. Anvil signs for them itself, so the page never holds a key. */
export const ANVIL = {
  deployer: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  keeper: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  visitor: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
} as const;

// Browser-extension wallets work without any account. WalletConnect needs a free project id.
const projectId: string | undefined = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID;
const wallets = projectId ? [injectedWallet, walletConnectWallet] : [injectedWallet];
const connectors = connectorsForWallets([{ groupName: "Wallets", wallets }], {
  appName: "Surety",
  projectId: projectId ?? "surety-injected-only",
});

export const wagmiConfig = createConfig({
  chains: [chain],
  connectors: isLocal ? [...connectors, mock({ accounts: [ANVIL.visitor] })] : connectors,
  transports: { [chain.id]: http(rpcUrl, { batch: true }) },
});
