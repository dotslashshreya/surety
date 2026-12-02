import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";

import { pageFor } from "./route";

// Each page brings its own code and styles: the landing page never loads the wallet libraries.
const Landing = lazy(() => import("./landing/Landing"));
const Vault = lazy(() => import("./Vault"));
const Page = pageFor(window.location.pathname) === "vault" ? Vault : Landing;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  </StrictMode>,
);
