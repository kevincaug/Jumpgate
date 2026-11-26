import { createContext } from "react";
import { DEFAULT_TERMINAL, type TerminalSettings } from "./settings";
import type { Theme } from "./theme";

/** What terminals need to draw themselves: the shown theme and terminal settings. */
export const AppearanceContext = createContext<{ theme: Theme; terminal: TerminalSettings }>({
  theme: "dark",
  terminal: DEFAULT_TERMINAL,
});
