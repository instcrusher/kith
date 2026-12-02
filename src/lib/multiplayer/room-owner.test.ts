import assert from "node:assert/strict";
import test from "node:test";
import { createRoomOwnerToken, isValidRoomOwnerToken } from "./room-owner.ts";

test("creates a cryptographically formatted 256-bit room owner token", () => {
  const token = createRoomOwnerToken();

  assert.equal(token.length, 64);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(isValidRoomOwnerToken(token), true);
});

test("rejects malformed or short owner tokens", () => {
  assert.equal(isValidRoomOwnerToken("abc"), false);
  assert.equal(isValidRoomOwnerToken("g".repeat(64)), false);
  assert.equal(isValidRoomOwnerToken(null), false);
});
