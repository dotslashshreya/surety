// The vault dashboard with its wallet and chain providers. Loaded only at /app, so the landing page stays light.
import { darkTheme, lightTheme, RainbowKitProvider } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";

import App from "./App";
import { wagmiConfig } from "./chain/config";
import "@rainbow-me/rainbowkit/styles.css";
import "./styles.css";

const queries = new QueryClient();
const theme = { lightMode: lightTheme(), darkMode: darkTheme() };

export default function Vault() {
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queries}>
        <RainbowKitProvider theme={theme}>
          <App />
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
