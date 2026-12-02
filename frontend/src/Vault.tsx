// The vault dashboard with its wallet and chain providers. Loaded only at /app, so the landing page stays light.
import { darkTheme, RainbowKitProvider } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";

import App from "./App";
import { wagmiConfig } from "./chain/config";
import "@rainbow-me/rainbowkit/styles.css";
import "./site/site.css";
import "./styles.css";

const queries = new QueryClient();
// The wallet modal in the site's own dark colours.
const theme = darkTheme({ accentColor: "#5ec1ec", accentColorForeground: "#0c1217", borderRadius: "medium" });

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
