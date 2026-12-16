// Provider registry. Only providers whose API has been verified are registered.
// Adding another provider means adding one module with the same contract as gemini.js
// and one line here; the Worker routes and the UI do not change.
import * as gemini from "./gemini.js";

export const PROVIDERS = { gemini };

// env.PROVIDER selects the adapter (default "gemini"). Returns null for an unknown name.
export function getProvider(env) {
  const wanted = String((env && env.PROVIDER) || "gemini").trim().toLowerCase();
  return PROVIDERS[wanted] || null;
}
