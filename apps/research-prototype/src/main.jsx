import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import { LiveApp } from "./LiveApp.jsx";
import EquityApp from "./EquityApp.jsx";
import "./styles.css";

function LiveWorkspace() {
  const [domain, setDomain] = React.useState(() => new URLSearchParams(location.search).get("domain"));
  function select(next, tab) {
    const url = new URL(location.href);
    url.searchParams.set("domain", next);
    if (next === "us-equity" && tab === "discover") url.searchParams.set("tab", tab);
    else url.searchParams.delete("tab");
    history.replaceState(null, "", url);
    setDomain(next);
  }
  return domain === "us-equity" ? (
    <EquityApp onResearch={() => select("research")} onEthereum={() => select("ethereum")} />
  ) : (
    <LiveApp
      initialKind={domain === "research" ? "research" : "ethereum"}
      onEquity={() => select("us-equity")}
      onDiscover={() => select("us-equity", "discover")}
    />
  );
}

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    {new URLSearchParams(location.search).get("mode") === "live" ? (
      <LiveWorkspace />
    ) : (
      <App />
    )}
  </React.StrictMode>
);
