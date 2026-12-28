import {
  type IntegrationsView,
  integrationClientViewSchema,
  integrationsViewSchema,
  integrationViewSchema,
} from "@shared/integrations";
import { expect, it } from "vitest";
import { z } from "zod";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { home } from "../../../tests/helpers/connectionHome";
import type { CoreDispatch } from "../dispatcher";

// Per-connection unavailable cause, client.unreadable, and client.recovery (`integration-unavailable-cause`):
// an older view or phone reads each integration row and addable entry strictly and
// does not list the change, so it never receives `unavailableCause`, `client.unreadable`,
// or `client.recovery` on list replies or pushes; a view listing the change receives them.
it("omits unavailableCause, client.unreadable, and client.recovery for views and phones without integration-unavailable-cause", async () => {
  const listed: IntegrationsView = {
    integrations: [
      {
        id: "google",
        kind: "google",
        name: "Google",
        account: "octo@example.com",
        health: "unavailable",
        unavailableCause: "sign-in-unreadable",
        paused: false,
        client: { kept: true },
        actions: [],
      },
      {
        id: "google-2",
        kind: "google",
        name: "Google (work)",
        account: "work@example.com",
        health: "unavailable",
        unavailableCause: "client-unreadable",
        paused: false,
        client: { kept: true, unreadable: true, recovery: "recovery-token-row" },
        actions: [],
      },
    ],
    addable: [
      {
        kind: "google",
        name: "Google",
        client: { kept: true, unreadable: true, recovery: "recovery-token-add" },
      },
    ],
  };
  const at = await home({
    dispatch: (async (channel) => {
      if (channel === "inf:integrations:list") return listed;
      throw new Error("Unexpected request");
    }) as CoreDispatch,
  });
  const grant = await at.join();
  const baseChanges = [
    "mcp-command-edit",
    "integration-sign-in-attempts",
    "integration-runs-at",
    "mcp-own-app-token-host",
    "x-integration",
    "google-accounts",
  ];
  const older = await connectClient(grant, { changes: baseChanges });
  const current = await connectClient(grant, {
    changes: [...baseChanges, "integration-unavailable-cause"],
  });
  const olderClientSchema = integrationClientViewSchema
    .omit({ unreadable: true, recovery: true })
    .strict();
  const olderView = integrationsViewSchema.extend({
    integrations: z.array(
      integrationViewSchema
        .omit({ unavailableCause: true, client: true })
        .extend({ client: olderClientSchema.optional() })
        .strict(),
    ),
    addable: z.array(
      z
        .object({
          kind: integrationViewSchema.shape.kind,
          name: z.string(),
          client: olderClientSchema.optional(),
        })
        .strict(),
    ),
  });
  const stripClient = <
    T extends { client?: { kept: boolean; unreadable?: true; recovery?: string } },
  >(
    entry: T,
  ) => {
    if (!entry.client) return entry;
    const { unreadable: _unreadable, recovery: _recovery, ...client } = entry.client;
    return { ...entry, client };
  };
  const asOlder = {
    ...listed,
    integrations: listed.integrations.map(({ unavailableCause: _cause, ...row }) =>
      stripClient(row),
    ),
    addable: listed.addable.map((entry) => stripClient(entry)),
  };

  expect(olderView.parse(await older.invoke("inf:integrations:list", []))).toEqual(asOlder);
  expect(await current.invoke("inf:integrations:list", [])).toEqual(listed);

  at.events.emit("inf:integrations", listed);
  const pushed = await older.push((push) => push.channel === "inf:integrations");
  expect(olderView.parse(pushed.payload)).toEqual(asOlder);
  expect((await current.push((push) => push.channel === "inf:integrations")).payload).toEqual(
    listed,
  );

  await older.close();
  await current.close();
});
