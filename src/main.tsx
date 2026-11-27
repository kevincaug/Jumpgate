import { createRoot } from "react-dom/client";
import App from "./App";
import { applyThemeMode, cachedThemeMode } from "./lib/theme";
import "./styles.css";

// Use the last theme straight away; the saved setting is confirmed on load.
applyThemeMode(cachedThemeMode());

// No <StrictMode>: its double-mounting would open every session twice.
createRoot(document.getElementById("root")!).render(<App />);
