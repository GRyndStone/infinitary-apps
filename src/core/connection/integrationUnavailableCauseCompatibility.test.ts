import {
  type IntegrationsView,
  integrationsViewSchema,
  integrationViewSchema,
} from "@shared/integrations";
import { expect, it } from "vitest";
import { z } from "zod";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { home } from "../../../tests/helpers/connectionHome";
import type { CoreDispatch } from "../dispatcher";

// Per-connection unavailable cause (`integration-unavailable-cause`): an older
// view or phone reads each integration row strictly and does not list the
// change, so it never receives `unavailableCause` on list replies or pushes;
// a view listing the change receives it.
it("omits unavailableCause (including entry-damage causes) for views and phones without integration-unavailable-cause", async () => {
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
        client: { kept: true },
        actions: [],
      },
    ],
    addable: [],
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
  const olderView = integrationsViewSchema.extend({
    integrations: z.array(integrationViewSchema.omit({ unavailableCause: true }).strict()),
  });
  const asOlder = {
    ...listed,
    integrations: listed.integrations.map(({ unavailableCause: _cause, ...row }) => row),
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
