import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";

const MIN_SECRET_BYTES = 32;
const RELOAD_THROTTLE_MS = 2_000;
const LEGACY_KID = "default";

const KeyringFileSchema = z.object({
  activeKid: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  keys: z.record(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), z.string().min(1)),
}).strict();

export interface SigningKeyMaterial {
  kid: string;
  key: Uint8Array;
}

export interface SecretKeyring {
  /** Returns the currently active signing key and its kid (hot-reloaded when backed by file:). */
  signingKey(): SigningKeyMaterial;
  /**
   * Resolves a verification key by JWT header kid.
   * Never iterates all keys blindly; omits legacy fallback once explicit named kids are configured.
   */
  verificationKey(kid?: string): Uint8Array;
  /** Returns SHA-256 fingerprints of all configured keys (used to verify distinct edge secrets). */
  fingerprints(): string[];
  /** Whether the keyring uses explicit named rotation kids rather than a single legacy string. */
  isRotatedKeyring(): boolean;
}

interface ParsedKeyringState {
  activeKid: string;
  keys: Map<string, Uint8Array>;
  legacySingleSecret: boolean;
}

function encodeSecret(raw: string, label: string): Uint8Array {
  const bytes = new TextEncoder().encode(raw);
  if (bytes.byteLength < MIN_SECRET_BYTES) {
    throw new Error(`Keyring secret '${label}' requires at least ${MIN_SECRET_BYTES} bytes`);
  }
  return bytes;
}

function parseRawKeyring(raw: string): ParsedKeyringState {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    const parsed = KeyringFileSchema.parse(JSON.parse(trimmed));
    const entries = Object.entries(parsed.keys);
    if (entries.length === 0) throw new Error("Keyring must contain at least one key");
    if (!(parsed.activeKid in parsed.keys)) {
      throw new Error(`Active kid '${parsed.activeKid}' is not present in keyring`);
    }
    const keys = new Map<string, Uint8Array>();
    for (const [kid, secret] of entries) {
      keys.set(kid, encodeSecret(secret, kid));
    }
    return { activeKid: parsed.activeKid, keys, legacySingleSecret: false };
  }

  // Backwards-compatible single static secret string.
  const key = encodeSecret(raw, LEGACY_KID);
  return {
    activeKid: LEGACY_KID,
    keys: new Map([[LEGACY_KID, key]]),
    legacySingleSecret: true,
  };
}

/**
 * Loads a secret keyring from one of three formats:
 *   1. Legacy raw secret string (>= 32 bytes) -> single key with kid "default"
 *   2. Inline JSON keyring: {"activeKid":"k2","keys":{"k1":"...","k2":"..."}}
 *   3. File reference: "file:/etc/dsh/secrets/keyring.json" (auto-reloads on mtime change)
 *
 * File-backed keyrings support zero-downtime Kubernetes Secret volume rotation
 * without restarting service Pods.
 */
export function loadSecretKeyring(source: string, reloadThrottleMs?: number): SecretKeyring {
  const envThrottle = process.env.DSH_KEYRING_RELOAD_MS !== undefined ? Number(process.env.DSH_KEYRING_RELOAD_MS) : undefined;
  const throttleMs =
    reloadThrottleMs ??
    (envThrottle !== undefined && Number.isSafeInteger(envThrottle) && envThrottle >= 0 ? envThrottle : RELOAD_THROTTLE_MS);
  const filePath = source.startsWith("file:") ? source.slice("file:".length) : undefined;
  let state: ParsedKeyringState;
  let lastMtimeMs = -1;
  let lastCheckAt = 0;
  let lastForceReloadAt = 0;

  const loadFromFile = (force: boolean, initial: boolean) => {
    if (!filePath) return;
    const now = Date.now();
    if (!initial) {
      if (force) {
        const cooldown = Math.min(throttleMs, 500);
        if (now - lastForceReloadAt < cooldown) return;
        lastForceReloadAt = now;
      } else if (now - lastCheckAt < throttleMs) {
        return;
      }
    }
    lastCheckAt = now;
    try {
      const stat = statSync(filePath);
      if (!initial && stat.mtimeMs === lastMtimeMs) return;
      const content = readFileSync(filePath, "utf8");
      state = parseRawKeyring(content);
      lastMtimeMs = stat.mtimeMs;
    } catch (error) {
      if (initial) throw error;
      // Fail-safe on transient file swap errors: keep last known valid keyring in memory.
    }
  };

  if (filePath) {
    loadFromFile(true, true);
  } else {
    state = parseRawKeyring(source);
  }

  return {
    signingKey(): SigningKeyMaterial {
      loadFromFile(false, false);
      return { kid: state.activeKid, key: state.keys.get(state.activeKid)! };
    },
    verificationKey(kid?: string): Uint8Array {
      loadFromFile(false, false);
      if (kid !== undefined) {
        let matched = state.keys.get(kid);
        if (!matched && filePath) {
          // On-demand reload when encountering a freshly rotated kid.
          loadFromFile(true, false);
          matched = state.keys.get(kid);
        }
        if (!matched) throw new Error(`Unknown signing key id: ${kid}`);
        return matched;
      }
      // Allow legacy tokens without a kid header only when a legacy/default key is present.
      const fallback = state.keys.get(LEGACY_KID);
      if (fallback) return fallback;
      throw new Error("Missing JWT kid header for rotated keyring");
    },
    fingerprints(): string[] {
      loadFromFile(false, false);
      return [...state.keys.values()].map(bytes => createHash("sha256").update(bytes).digest("hex"));
    },
    isRotatedKeyring(): boolean {
      loadFromFile(false, false);
      return !state.legacySingleSecret;
    },
  };
}

/**
 * Validates that multiple service edge keyrings do not share any underlying key material.
 */
export function assertDistinctKeyrings(sources: string[]): void {
  const seen = new Set<string>();
  for (const source of sources) {
    const keyring = loadSecretKeyring(source);
    const localFingerprints = new Set(keyring.fingerprints());
    for (const fp of localFingerprints) {
      if (seen.has(fp)) {
        throw new Error("Distinct service secrets required");
      }
      seen.add(fp);
    }
  }
}
