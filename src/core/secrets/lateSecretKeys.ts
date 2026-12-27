import type { IntegrationKeys } from "../integrations";
import type { SecretBroker } from "./brokers";
import type { KeyPlace } from "./keyPlaces";
import type { SecretsSettings } from "./settings";

/**
 * Secrets is built after the crew it raises cards through; a sign-in's key
 * and the reporting connection's headers reach it through these keys. Until
 * `attach` they keep nothing, and a use answers unavailable as not ready,
 * never as locked or gone: a connection's calls wait for the attach instead
 * (`KeysReady`). A broker or a key field registered before then joins Secrets at `attach`.
 */
export function lateSecretKeys(shown: () => boolean): {
  keys: IntegrationKeys;
  attach: (secrets: SecretsSettings) => void;
} {
  let attached: SecretsSettings | undefined;
  const brokers: SecretBroker[] = [];
  const places: KeyPlace[] = [];
  const availableListeners = new Set<() => Promise<void> | void>();
  const availableUnsubs = new Map<() => Promise<void> | void, () => void>();
  return {
    keys: {
      shown,
      reference: async (label) => attached?.reference(label),
      keepHidden: async (input) => attached?.keepHidden(input),
      keepHiddenEntry: async (input) => attached?.keepHiddenEntry(input),
      hiddenEntryIdentity: async (ref) =>
        (await attached?.hiddenEntryIdentity(ref)) ?? { kind: "unavailable" },
      programKeys: async () => attached?.programKeys(),
      forgetHidden: async (ref, expected) => (await attached?.forgetHidden(ref, expected)) ?? false,
      registerBroker: (broker) => {
        if (attached) attached.registerBroker(broker);
        else brokers.push(broker);
      },
      registerPlace: (place) => {
        if (attached) attached.registerPlace(place);
        else places.push(place);
      },
      use: async (input, options) =>
        (await attached?.use(input, options)) ?? {
          state: "unavailable" as const,
          why: "not-ready" as const,
        },
      confirmAbsence: async (expectedGenerations, expectedMissing) =>
        (await attached?.confirmAbsence(expectedGenerations, expectedMissing)) ?? "unreadable",
      inspectEntries: async (refs) =>
        (await attached?.inspectEntries(refs)) ?? { kind: "custody-unavailable" },
      onAvailable: (listener) => {
        if (attached) return attached.onAvailable(listener);
        availableListeners.add(listener);
        return () => {
          availableListeners.delete(listener);
          const unsub = availableUnsubs.get(listener);
          if (unsub) {
            availableUnsubs.delete(listener);
            unsub();
          }
        };
      },
    },
    attach: (secrets) => {
      attached = secrets;
      for (const broker of brokers.splice(0)) secrets.registerBroker(broker);
      for (const place of places.splice(0)) secrets.registerPlace(place);
      for (const listener of availableListeners) {
        availableUnsubs.set(listener, secrets.onAvailable(listener));
      }
      availableListeners.clear();
    },
  };
}
