/** Loads the person's saved preferences and assistant settings once we know where they live (see stored.ts). */
import { type AiSettings, NO_AI_SETTINGS, clearConversation, stopAssistant, useAi } from "./ai";
import type { Prefs } from "./prefs";
import { adoptBrowserCopy, readStored, setStorageMode } from "./stored";
import { applyLoadedPrefs, useApp } from "./store";

let owner: string | null = null;

/** Who last signed in here. After a session ends the open design stays for them, but never for somebody else. */
export const lastUser = () => owner;

export async function loadUserSettings() {
  const p = useApp.getState().platform;
  if (p.kind === "server") {
    if (p.config.auth === "required" && !p.user) return setStorageMode("pending"); // signed out: nothing to load
    setStorageMode("remote");
    owner = p.user?.id ?? null;
  } else {
    setStorageMode("local");
  }
  try {
    await adoptBrowserCopy("prefs");
    await adoptBrowserCopy("ai");
    const prefs = await readStored<Partial<Prefs>>("prefs");
    if (prefs) applyLoadedPrefs(prefs);
    const ai = await readStored<AiSettings>("ai");
    if (ai && Array.isArray(ai.providers)) useAi.setState({ settings: ai });
  } catch {
    /* the defaults stay; nothing is overwritten */
  }
}

/** On sign-out: nothing of the person (not even provider keys) stays in memory. */
export function forgetUserSettings() {
  setStorageMode("pending");
  // The conversation the provider is sent, not only the one on screen: the next person's request must not carry it.
  stopAssistant();
  clearConversation();
  useAi.setState({ settings: NO_AI_SETTINGS });
}
