import assert from "node:assert/strict";
import test from "node:test";

import { createTokenProvider } from "../src/db/client.js";

test("the token provider fetches a fresh token on each call", async () => {
  const tokens = ["token-one", "token-two"];
  let calls = 0;

  const provider = createTokenProvider({
    async getAuthToken() {
      return tokens[calls++]!;
    },
  });

  assert.equal(await provider(), "token-one");
  assert.equal(await provider(), "token-two");
  assert.equal(calls, 2);
});
