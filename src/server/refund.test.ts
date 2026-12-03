import test from "node:test";
import assert from "node:assert/strict";
import { refundScan } from "./refund.ts";

type Call = { fn: string; args: unknown };

function fakeAdmin(error: unknown = null) {
  const calls: Call[] = [];
  return {
    calls,
    client: {
      rpc: async (fn: string, args: unknown) => {
        calls.push({ fn, args });
        return { error };
      },
    },
  };
}

test("refundScan refunds exactly one scan for the given user", async () => {
  const { calls, client } = fakeAdmin();
  assert.equal(await refundScan(client, "user-1"), true);
  assert.deepEqual(calls, [{ fn: "refund_extraction", args: { p_user: "user-1" } }]);
});

test("refundScan reports a failed refund without throwing", async (t) => {
  t.mock.method(console, "error", () => {});
  const { client } = fakeAdmin({ message: "boom" });
  assert.equal(await refundScan(client, "user-1"), false);
});
