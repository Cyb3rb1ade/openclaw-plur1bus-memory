/**
 * lib/media/active-profile.js: which media profile is the live one (design media-switch-design.md 1.5, package B1-13a).
 *
 * Once a media generation was switched, the register (`generation-register.js`) is the source of truth for the identity of the store,
 * the provider of the worker and the source of the next re-embedding; the configuration only says which profile an administrator
 * wishes. The register wins; a deviating configuration shows up as `mismatch` in the status and is never written back.
 *
 * Loaded only behind `mediaSpace.enabled` (dynamic `import()` at the two adapter places that used `pickMediaProfile` alone).
 */

import { profileFingerprintId } from "../local-inference/profiles.js";
import { mediaIdentityFromFingerprint } from "./reembed.js";

/**
 * Resolve the active media profile.
 * @param {object} input
 * @param {{embeddingProfiles?: object[]}|null} input.local Normalised `localInference` config (null when it is invalid).
 * @param {{present: boolean, active: {fingerprintId?: string, fingerprint?: object}}} input.register Result of `readRegister`.
 * @param {(config: object, id: string) => object|null} input.resolveProfile Profile lookup of the local inference config.
 * @param {(local: object|null, resolveProfile: Function) => object|null} input.pickMediaProfile Choice by configuration (the behaviour before the register).
 * @returns {{profile: object|null, identity: object|null, source: "register"|"config", fingerprintId: string|null, configuredId: string|null, mismatch: boolean, activeMissing: boolean}}
 *   `identity` is set only for the register case (it comes from the register's fingerprint, so the store stays usable when the profile left the
 *   configuration); `activeMissing` means the register names a profile the configuration does not have: the worker then writes nothing.
 */
export function resolveActiveMediaProfile({ local, register, resolveProfile, pickMediaProfile }) {
  const configured = pickMediaProfile(local, resolveProfile);
  const configuredFingerprint = configured ? profileFingerprintId(configured) : null;
  if (!register?.present) {
    return { profile: configured, identity: null, source: "config", fingerprintId: configuredFingerprint, configuredId: configured?.id ?? null, mismatch: false, activeMissing: false };
  }
  const wanted = register.active.fingerprintId;
  const profile = (local?.embeddingProfiles ?? []).find((candidate) => candidate.media && profileFingerprintId(candidate) === wanted) ?? null;
  return {
    profile,
    identity: mediaIdentityFromFingerprint(register.active.fingerprint),
    source: "register",
    fingerprintId: wanted,
    configuredId: configured?.id ?? null,
    mismatch: configuredFingerprint !== wanted,
    activeMissing: profile === null,
  };
}
