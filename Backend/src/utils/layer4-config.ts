export type Layer4Method = "voice" | "totp";

/**
 * Feature flag controlling which Layer 4 factor is active.
 * Defaults to 'voice' so existing voice authentication remains untouched
 * until TOTP passes full end-to-end testing.
 */
export function getLayer4Method(): Layer4Method {
  const raw = (process.env.LAYER4_METHOD ?? "").trim().toLowerCase();
  if (!raw || raw === "voice") return "voice";
  if (raw === "totp") return "totp";
  throw new Error(
    `[CONFIG] Invalid LAYER4_METHOD '${raw}'. Expected 'voice' or 'totp'.`
  );
}

export function isTotpLayer4(): boolean {
  return getLayer4Method() === "totp";
}
