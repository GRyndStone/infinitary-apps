import {
  type SecretsView,
  secretApprovalDeviceSchema,
  secretReadPermissionSchema,
  secretRefSchema,
  secretRuleSchema,
  secretStateSchema,
  secretsViewSchema,
} from "@shared/secrets";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { home } from "../../../tests/helpers/connectionHome";
import type { CoreDispatch } from "../dispatcher";

// Intent: a Secrets view (`inf:secrets:view`, `inf:secrets:entry`,
// `inf:secrets:action`) uses `z.strictObject`, so any optional field added by a
// newer contract change makes the entire Secrets page unreadable on an older
// paired desktop window (such as 0.8.19) unless the home strips fields whose
// contract changes the requesting view did not list.

const REVISION = "a".repeat(64);
const DIGEST = "b".repeat(64);

/** Exact 0.8.19 (`ac237236`) strict schema for `SecretsView` and its nested shapes. */
const v0819ConsumerSchema = z.enum(["usage-report", "web-search", "decision-models"]);
const v0819MetadataSchema = z.strictObject({
  ref: secretRefSchema,
  label: z.string(),
  version: z.number().int().positive(),
  revision: z.string().regex(/^[0-9a-f]{64}$/),
  updatedAt: z.number(),
  environment: z.string(),
  lastRequest: z.number().nullable(),
  lastTask: z.string().optional(),
  lastCopied: z.literal(true).optional(),
  kept: z.literal(true).optional(),
  forProgram: z.literal(true).optional(),
  consumer: v0819ConsumerSchema.optional(),
  unnamed: z.literal(true).optional(),
});
const v0819UseSchema = z.strictObject({
  request: z.string(),
  state: secretStateSchema,
  reason: z.string(),
  recipient: z.string(),
  facts: z.array(z.strictObject({ name: z.string(), value: z.string() })),
  secrets: z.array(
    z.strictObject({
      ref: z.string(),
      label: z.string(),
      version: z.number(),
      environment: z.string(),
    }),
  ),
  shortReadEligible: z.boolean(),
  expires: z.number().nullable(),
  exitCode: z.number().optional(),
});
const v0819HistorySchema = z.strictObject({
  request: z.string(),
  intent: z.string(),
  program: z.string(),
  secrets: z.array(z.string()),
  reason: z.string(),
  requestedAt: z.number(),
  state: secretStateSchema,
  exitCode: z.number().optional(),
  approval: z.enum(["local", "remote", "rule", "short-read"]).optional(),
  signIn: z.literal(true).optional(),
  given: z.literal(true).optional(),
  computer: z.string().optional(),
  brought: z.string().optional(),
  copied: z.literal(true).optional(),
  forTask: z.literal(true).optional(),
  device: z.string().optional(),
  reconciled: z.literal(true).optional(),
  recoveredFrom: z.string().optional(),
  recoveredAt: z.number().optional(),
  counted: z
    .strictObject({
      uses: z.number().int().positive(),
      first: z.number(),
      states: z.partialRecord(secretStateSchema, z.number().int().positive()),
    })
    .optional(),
});
const v0819AllowanceSchema = z.strictObject({
  id: z.string(),
  program: z.string(),
  secrets: z.array(z.string()),
  task: z.string(),
  computer: z.string().optional(),
});
const v0819PhoneSetupSchema = z.strictObject({
  paired: z.string(),
  state: z.enum(["waiting", "comparing"]),
  card: z.string().optional(),
  needs: z.enum(["windows-hello"]).optional(),
});
const v0819QuestionSchema = z.strictObject({
  handedOff: z.literal(true).optional(),
  about: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("forget"), ref: secretRefSchema }),
    z.strictObject({ kind: z.literal("rule"), rule: z.string() }),
    z.strictObject({ kind: z.literal("device"), device: z.string() }),
    z.strictObject({ kind: z.literal("history") }),
  ]),
  title: z.string(),
  lines: z.array(z.string()),
  confirm: z.strictObject({ label: z.string(), pass: z.string() }),
  keep: z.strictObject({ label: z.string(), pass: z.string() }),
  removal: z
    .strictObject({
      request: z.string(),
      home: z.string(),
      digest: z.string(),
      nonce: z.string(),
      expires: z.number(),
    })
    .optional(),
});
const v0819SecretsViewSchema = z.strictObject({
  availability: z.enum([
    "not-enabled",
    "available",
    "locked",
    "unavailable",
    "uninitialized",
    "lost",
    "tampered",
  ]),
  home: z.string().nullable(),
  offeredCard: z.string().nullable(),
  question: v0819QuestionSchema.nullable().optional(),
  signedRemovalsHere: z.boolean().optional(),
  setUpHere: z.boolean().optional(),
  pairedCopyHere: z.boolean().optional(),
  removalMac: z.string().optional(),
  entries: z.array(v0819MetadataSchema),
  uses: z.array(v0819UseSchema),
  rules: z.array(secretRuleSchema),
  history: z.array(v0819HistorySchema),
  historyBytes: z.number().nonnegative(),
  recoveryAvailable: z.boolean(),
  reads: z.array(secretReadPermissionSchema),
  allowances: z.array(v0819AllowanceSchema).optional(),
  devices: z.array(secretApprovalDeviceSchema),
  phones: z.array(v0819PhoneSetupSchema).optional(),
  copy: z.enum(["ready", "no-confirmation"]).optional(),
  allows: z.enum(["here", "elsewhere", "nowhere"]).optional(),
  install: z.enum(["appimage", "nix", "package", "other"]).optional(),
  desktop: z.enum(["none", "remote"]).optional(),
  setup: z.enum(["no-keyring", "no-store"]).optional(),
  keyringPassword: z.boolean().optional(),
  copied: z
    .strictObject({ ref: secretRefSchema, clears: z.number(), concealed: z.boolean() })
    .optional(),
  message: z.string().nullable(),
  saved: z.strictObject({ ref: secretRefSchema, version: z.number().int().positive() }).optional(),
});

/** Contract changes known to a 0.8.19 desktop view (everything before post-0.8.19 fields). */
const V0819_CHANGES = [
  "secrets-from-a-view",
  "secrets-view-setup",
  "secrets-keyring-password",
  "secrets-view-allows",
  "secrets-view-desktop",
  "secrets-task-allowance",
  "secrets-copy-value",
  "signed-secret-removals",
  "secrets-program-keys",
  "secret-history-counted",
  "secret-uses-elsewhere",
  "secrets-bring",
  "secret-task-yes-elsewhere",
  "secret-approver-windows-hello",
  "web-search-services",
  "decision-model-keys",
] as const;

/** Post-0.8.19 changes added to SecretsView after `ac237236`. */
const POST_0819_CHANGES = [
  "secret-always-allowed",
  "secrets-view-no-password",
  "secrets-view-restart",
  "secret-use-failure",
  "live-voice-calls",
  "linux-sealed-secrets",
  "signed-secret-upkeep",
  "secrets-headless-remote-init",
] as const;

/** Every contract change gating an optional SecretsView field or nested field. */
const ALL_GATED_CHANGES = [...V0819_CHANGES.slice(1), ...POST_0819_CHANGES] as const;

/** A SecretsView populated with every current optional field, valid under current `secretsViewSchema`. */
function fullSecretsView(overrides: Partial<SecretsView> = {}): SecretsView {
  return secretsViewSchema.parse({
    availability: "available",
    home: "home-id",
    offeredCard: null,
    question: {
      handedOff: true,
      about: { kind: "forget", ref: "deploy-key" },
      title: "Forget Deploy key?",
      lines: ["This removes the secret."],
      confirm: { label: "Forget", pass: "pass-1" },
      keep: { label: "Keep", pass: "pass-2" },
      removal: {
        request: "req-1",
        home: "home-id",
        digest: DIGEST,
        nonce: "nonce-1",
        expires: 1_900_000_000_000,
      },
    },
    removalMac: "Studio Mac",
    entries: [
      {
        ref: "deploy-key",
        label: "Deploy key",
        version: 1,
        revision: REVISION,
        updatedAt: 1_700_000_000_000,
        environment: "staging",
        lastRequest: 1_700_000_100_000,
        lastTask: "Deploy staging",
        lastCopied: true,
        kept: true,
        forProgram: true,
        consumer: "live-voice",
        unnamed: true,
      },
    ],
    uses: [
      {
        request: "use-1",
        state: "completed",
        reason: "Run deploy",
        recipient: "deploy",
        facts: [{ name: "Program", value: "/usr/bin/deploy" }],
        secrets: [{ ref: "deploy-key", label: "Deploy key", version: 1, environment: "staging" }],
        shortReadEligible: false,
        expires: null,
        exitCode: 1,
        failure: { reason: "not-started", code: "ENOENT" },
      },
    ],
    rules: [{ id: "rule-1", effect: "allow", secret: "deploy-key" }],
    history: [
      {
        request: "hist-1",
        intent: "intent-1",
        program: "/usr/bin/deploy",
        secrets: ["deploy-key"],
        reason: "Run deploy",
        requestedAt: 1_700_000_100_000,
        state: "completed",
        exitCode: 1,
        failure: { reason: "not-started", code: "ENOENT" },
        approval: "rule",
        signIn: true,
        given: true,
        computer: "Work Mac",
        brought: "1Password",
        copied: true,
        forTask: true,
        bySetting: true,
        counted: { uses: 3, first: 1_700_000_000_000, states: { completed: 3 } },
      },
    ],
    historyBytes: 512,
    recoveryAvailable: true,
    reads: [],
    allowances: [
      {
        id: "allow-1",
        program: "/usr/bin/deploy",
        secrets: ["deploy-key"],
        task: "Deploy staging",
        computer: "Work Mac",
      },
    ],
    alwaysAllowed: ["deploy-key"],
    alwaysOff: true,
    devices: [],
    phones: [{ paired: "win-pc", state: "waiting", needs: "windows-hello" }],
    copy: "ready",
    allows: "elsewhere",
    install: "package",
    desktop: "none",
    noPassword: true,
    setup: "no-keyring",
    restart: true,
    keyringPassword: true,
    seal: "user",
    copyLocked: true,
    setupConfirmation: "signed",
    remoteInitHere: true,
    copied: { ref: "deploy-key", clears: 1_700_000_200_000, concealed: true },
    message: null,
    ...overrides,
  });
}

type GatedCheck = {
  change: (typeof ALL_GATED_CHANGES)[number];
  view?: Partial<SecretsView>;
  present: (view: SecretsView) => boolean;
  absent: (view: SecretsView) => boolean;
};

const GATED_FIELD_CHECKS: readonly GatedCheck[] = [
  {
    change: "secret-always-allowed",
    present: (v) =>
      v.alwaysAllowed !== undefined && v.alwaysOff === true && v.history[0]?.bySetting === true,
    absent: (v) =>
      v.alwaysAllowed === undefined &&
      v.alwaysOff === undefined &&
      v.history[0]?.bySetting === undefined,
  },
  {
    change: "secrets-view-no-password",
    present: (v) => v.noPassword === true,
    absent: (v) => v.noPassword === undefined,
  },
  {
    change: "secrets-view-restart",
    present: (v) => v.restart === true,
    absent: (v) => v.restart === undefined,
  },
  {
    change: "secret-use-failure",
    present: (v) => v.uses[0]?.failure !== undefined && v.history[0]?.failure !== undefined,
    absent: (v) => v.uses[0]?.failure === undefined && v.history[0]?.failure === undefined,
  },
  {
    change: "secrets-view-setup",
    present: (v) => v.setup === "no-keyring",
    absent: (v) => v.setup === undefined,
  },
  {
    change: "secrets-keyring-password",
    present: (v) => v.keyringPassword === true,
    absent: (v) => v.keyringPassword === undefined,
  },
  {
    change: "secrets-view-allows",
    present: (v) => v.allows === "elsewhere" && v.install === "package",
    absent: (v) => v.allows === undefined && v.install === undefined,
  },
  {
    change: "secrets-view-desktop",
    present: (v) => v.desktop === "none",
    absent: (v) => v.desktop === undefined,
  },
  {
    change: "secrets-task-allowance",
    present: (v) => v.allowances !== undefined && v.history[0]?.forTask === true,
    absent: (v) => v.allowances === undefined && v.history[0]?.forTask === undefined,
  },
  {
    change: "secrets-copy-value",
    present: (v) =>
      v.copy === "ready" &&
      v.copied !== undefined &&
      v.entries[0]?.lastCopied === true &&
      v.history[0]?.copied === true,
    absent: (v) =>
      v.copy === undefined &&
      v.copied === undefined &&
      v.entries[0]?.lastCopied === undefined &&
      v.history[0]?.copied === undefined,
  },
  {
    change: "signed-secret-removals",
    present: (v) =>
      v.removalMac === "Studio Mac" &&
      v.question?.removal !== undefined &&
      v.question?.handedOff === true,
    absent: (v) =>
      v.removalMac === undefined &&
      v.question?.removal === undefined &&
      v.question?.handedOff === undefined,
  },
  {
    change: "secrets-program-keys",
    present: (v) => v.entries[0]?.forProgram === true && v.history[0]?.given === true,
    absent: (v) => v.entries[0]?.forProgram === undefined && v.history[0]?.given === undefined,
  },
  {
    change: "secret-history-counted",
    present: (v) => v.history[0]?.counted !== undefined,
    absent: (v) => v.history[0]?.counted === undefined,
  },
  {
    change: "secret-uses-elsewhere",
    present: (v) => v.history[0]?.computer === "Work Mac",
    absent: (v) => v.history[0]?.computer === undefined,
  },
  {
    change: "secrets-bring",
    present: (v) => v.history[0]?.brought === "1Password",
    absent: (v) => v.history[0]?.brought === undefined,
  },
  {
    change: "secret-task-yes-elsewhere",
    present: (v) => v.allowances?.[0]?.computer === "Work Mac",
    absent: (v) => v.allowances?.[0]?.computer === undefined,
  },
  {
    change: "secret-approver-windows-hello",
    present: (v) => v.phones?.[0]?.needs === "windows-hello",
    absent: (v) => v.phones?.[0]?.needs === undefined,
  },
  {
    change: "live-voice-calls",
    present: (v) => v.entries[0]?.consumer === "live-voice",
    absent: (v) => v.entries[0]?.consumer === undefined && v.entries[0]?.unnamed === undefined,
  },
  {
    change: "linux-sealed-secrets",
    present: (v) => v.seal === "user" && v.copyLocked === true,
    absent: (v) => v.seal === undefined && v.copyLocked === undefined,
  },
  {
    change: "signed-secret-upkeep",
    present: (v) => v.setupConfirmation === "signed",
    absent: (v) => v.setupConfirmation === undefined,
  },
  {
    change: "secrets-headless-remote-init",
    present: (v) => v.remoteInitHere === true,
    absent: (v) => v.remoteInitHere === undefined,
  },
];

async function setupHome(view: SecretsView) {
  const at = await home({
    dispatch: (async (channel) => {
      if (
        channel === "inf:secrets:view" ||
        channel === "inf:secrets:entry" ||
        channel === "inf:secrets:action"
      )
        return view;
      throw new Error(`Unexpected channel ${channel}`);
    }) as CoreDispatch,
  });
  return at.join();
}

describe("SecretsView wire compatibility for older paired views", () => {
  it("strips post-0.8.19 fields across view, entry, and action so 0.8.19 strictObject parses headless-Linux responses", async () => {
    const view = fullSecretsView({
      availability: "uninitialized",
      question: {
        about: { kind: "always", ref: "deploy-key" },
        title: "Ask again for Deploy key?",
        lines: ["Future uses will ask."],
        confirm: { label: "Ask again", pass: "pass-a" },
        keep: { label: "Keep", pass: "pass-b" },
      },
    });
    const grant = await setupHome(view);
    const v0819 = await connectClient(grant, { changes: [...V0819_CHANGES] });
    const current = await connectClient(grant, {
      changes: ["secrets-from-a-view", ...ALL_GATED_CHANGES],
    });
    try {
      const entryArgs = [
        {
          label: "Deploy key",
          value: "invented-secret-value",
          expectedVersion: 0,
          expectedRevision: null,
          environment: "staging",
        },
      ];
      const actionArgs = [{ kind: "unlock" }];

      for (const [channel, args] of [
        ["inf:secrets:view", []],
        ["inf:secrets:entry", entryArgs],
        ["inf:secrets:action", actionArgs],
      ] as const) {
        const olderRead = await v0819.invoke(channel, [...args]);
        const parsed = v0819SecretsViewSchema.safeParse(olderRead);
        expect(parsed.success, `${channel}: ${parsed.success ? "" : parsed.error.message}`).toBe(
          true,
        );
        if (parsed.success) {
          expect(parsed.data.availability).toBe("uninitialized");
          expect(parsed.data.setup).toBe("no-keyring");
          expect(parsed.data.keyringPassword).toBe(true);
          expect(parsed.data.desktop).toBe("none");
          expect(parsed.data.question).toBeNull();
        }

        const currentRead = secretsViewSchema.parse(await current.invoke(channel, [...args]));
        expect(currentRead.alwaysAllowed).toEqual(["deploy-key"]);
        expect(currentRead.alwaysOff).toBe(true);
        expect(currentRead.noPassword).toBe(true);
        expect(currentRead.restart).toBe(true);
        expect(currentRead.uses[0]?.failure).toEqual({ reason: "not-started", code: "ENOENT" });
        expect(currentRead.history[0]?.failure).toEqual({ reason: "not-started", code: "ENOENT" });
        expect(currentRead.history[0]?.bySetting).toBe(true);
        expect(currentRead.question?.about).toEqual({ kind: "always", ref: "deploy-key" });
        expect(currentRead.entries[0]?.consumer).toBe("live-voice");
        expect(currentRead.remoteInitHere).toBe(true);
      }
    } finally {
      await v0819.close();
      await current.close();
    }
  });

  // Bounded formal check (Rule 1): for every one of the 21 contract-gated SecretsView changes,
  // omitting exactly that change strips its fields while preserving every other listed change's
  // fields across inf:secrets:view, inf:secrets:entry, and inf:secrets:action; listing none strips all.
  // Also verifies the `question.about.kind === "always"` variant under `secret-always-allowed`
  // against both the current schema and the released 0.8.19 strict reader.
  it("bounded check: omits every unlisted change's fields and preserves every listed change's fields across all 21 gated changes and always-question variant", async () => {
    const view = fullSecretsView();
    const grant = await setupHome(view);
    const channels = [
      ["inf:secrets:view", []],
      [
        "inf:secrets:entry",
        [
          {
            label: "Deploy key",
            value: "invented-secret-value",
            expectedVersion: 0,
            expectedRevision: null,
            environment: "staging",
          },
        ],
      ],
      ["inf:secrets:action", [{ kind: "unlock" }]],
    ] as const;

    const bare = await connectClient(grant, { changes: ["secrets-from-a-view"] });
    try {
      for (const [channel, args] of channels) {
        const read = secretsViewSchema.parse(await bare.invoke(channel, [...args]));
        for (const check of GATED_FIELD_CHECKS) {
          expect(check.absent(read), `bare ${channel} must omit ${check.change}`).toBe(true);
        }
      }
    } finally {
      await bare.close();
    }

    for (const omitted of GATED_FIELD_CHECKS) {
      const listed = [
        "secrets-from-a-view",
        ...ALL_GATED_CHANGES.filter((name) => name !== omitted.change),
      ];
      const client = await connectClient(grant, { changes: listed });
      try {
        for (const [channel, args] of channels) {
          const read = secretsViewSchema.parse(await client.invoke(channel, [...args]));
          expect(omitted.absent(read), `${channel} omitting ${omitted.change}`).toBe(true);
          for (const kept of GATED_FIELD_CHECKS) {
            if (kept.change === omitted.change) continue;
            // `secret-task-yes-elsewhere` lives inside `allowances`, which `secrets-task-allowance` omits whole.
            if (
              omitted.change === "secrets-task-allowance" &&
              kept.change === "secret-task-yes-elsewhere"
            )
              continue;
            expect(
              kept.present(read),
              `${channel} omitting ${omitted.change} must keep ${kept.change}`,
            ).toBe(true);
          }
        }
      } finally {
        await client.close();
      }
    }

    // Verify `question.about.kind === "always"` specifically under `secret-always-allowed` across
    // all three reply channels: omitted when unlisted (passing the released 0.8.19 strict schema)
    // and preserved when listed.
    const alwaysQuestionView = fullSecretsView({
      question: {
        handedOff: true,
        about: { kind: "always", ref: "deploy-key" },
        title: "Ask again for Deploy key?",
        lines: ["Future uses will ask."],
        confirm: { label: "Ask again", pass: "pass-a" },
        keep: { label: "Keep", pass: "pass-b" },
        removal: {
          request: "req-1",
          home: "home-id",
          digest: DIGEST,
          nonce: "nonce-1",
          expires: 1_900_000_000_000,
        },
      },
    });
    const alwaysGrant = await setupHome(alwaysQuestionView);
    const withoutAlways = await connectClient(alwaysGrant, {
      changes: [
        "secrets-from-a-view",
        ...ALL_GATED_CHANGES.filter((name) => name !== "secret-always-allowed"),
      ],
    });
    const released0819 = await connectClient(alwaysGrant, { changes: [...V0819_CHANGES] });
    const withAlways = await connectClient(alwaysGrant, {
      changes: ["secrets-from-a-view", ...ALL_GATED_CHANGES],
    });
    try {
      for (const [channel, args] of channels) {
        const omittedRead = secretsViewSchema.parse(await withoutAlways.invoke(channel, [...args]));
        expect(omittedRead.question, `${channel} omitting secret-always-allowed`).toBeNull();

        const releasedRead = v0819SecretsViewSchema.safeParse(
          await released0819.invoke(channel, [...args]),
        );
        expect(
          releasedRead.success,
          `${channel} 0.8.19 strict reader with always-question: ${releasedRead.success ? "" : releasedRead.error.message}`,
        ).toBe(true);
        if (releasedRead.success) expect(releasedRead.data.question).toBeNull();

        const keptRead = secretsViewSchema.parse(await withAlways.invoke(channel, [...args]));
        expect(keptRead.question?.about, `${channel} listing secret-always-allowed`).toEqual({
          kind: "always",
          ref: "deploy-key",
        });
      }
    } finally {
      await withoutAlways.close();
      await released0819.close();
      await withAlways.close();
    }
  });
});
