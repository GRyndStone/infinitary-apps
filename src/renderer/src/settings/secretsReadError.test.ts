import * as m from "@shared/i18n/messages.generated";
import { SECRETS_WORDS } from "@shared/secrets";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { secretsReadError } from "./secretsReadError";

describe("secretsReadError", () => {
  it("reports schema mismatches as load/save failures without claiming storage failed or blaming a newer home", () => {
    const parsed = z.strictObject({ availability: z.literal("available") }).safeParse({
      availability: "available",
      alwaysAllowed: [],
    });
    if (parsed.success) throw new Error("expected strict schema failure");

    expect(secretsReadError(parsed.error, { there: "Linux PC", kind: "read" })).toBe(
      m.settingsSaveLoadFailed(),
    );
    expect(secretsReadError(parsed.error, { there: "Linux PC", kind: "action" })).toBe(
      m.settingsSaveFailed(),
    );
    expect(secretsReadError(parsed.error, { there: null, kind: "read" })).toBe(
      m.settingsSaveLoadFailed(),
    );
    expect(secretsReadError(parsed.error, { there: null, kind: "action" })).toBe(
      m.settingsSaveFailed(),
    );

    const ipcZod = new Error(
      `Error invoking remote method 'inf:secrets:view': ZodError: [{"code":"unrecognized_keys","keys":["alwaysAllowed"]}]`,
    );
    expect(secretsReadError(ipcZod, { there: "Linux PC", kind: "read" })).toBe(
      m.settingsSaveLoadFailed(),
    );
    expect(secretsReadError(ipcZod, { there: "Linux PC", kind: "read" })).not.toBe(
      SECRETS_WORDS.unavailable,
    );
  });

  it("reserves newer-version update wording for negotiated version refusals", () => {
    const readOnly = new Error(
      "Error invoking remote method 'inf:secrets:action': inf:secrets:action changes something, and a device on contract 10.1.0 only reads from a home on 11.0.0 until it is updated.",
    );
    expect(secretsReadError(readOnly, { there: "Linux PC", kind: "action" })).toBe(
      m.viewPillNewer({ name: "Linux PC" }),
    );
    expect(secretsReadError(readOnly, { there: null, kind: "action" })).toBe(
      m.settingsSaveFailed(),
    );
  });

  it("classifies transport/out-of-reach and channel refusals separately from storage failures", () => {
    expect(
      secretsReadError(new Error("Linux PC is out of reach."), {
        there: "Linux PC",
        kind: "read",
      }),
    ).toBe(m.viewOwnListOutOfReach({ mac: "Linux PC" }));

    expect(
      secretsReadError(
        new Error("Error invoking remote method 'inf:secrets:view': Connection closed"),
        { there: "Linux PC", kind: "read" },
      ),
    ).toBe(m.viewOwnListOutOfReach({ mac: "Linux PC" }));

    expect(
      secretsReadError(
        new Error(
          "Error invoking remote method 'inf:secrets:view': inf:secrets:view is answered only on the first mate's computer.",
        ),
        { there: "Linux PC", kind: "read" },
      ),
    ).toBe("inf:secrets:view is answered only on the first mate's computer.");
  });

  it("keeps SECRETS_WORDS.unavailable for generic storage read and action failures", () => {
    expect(
      secretsReadError(new Error("storage read failed"), { there: "Mac Pro", kind: "read" }),
    ).toBe(SECRETS_WORDS.unavailable);
    expect(secretsReadError(new Error("action failed"), { there: "Mac Pro", kind: "action" })).toBe(
      SECRETS_WORDS.unavailable,
    );
  });
});
