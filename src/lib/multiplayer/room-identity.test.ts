import assert from "node:assert/strict";
import test from "node:test";
import { createRoomSessionToken, loadRoomIdentityId } from "./room-identity.ts";

test("room identity is a private random token stable for the current session", () => {
  const first = loadRoomIdentityId();
  const second = loadRoomIdentityId();

  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(second, first);
});

test("room session tokens are fresh and 256-bit hex credentials", () => {
  const first = createRoomSessionToken();
  const second = createRoomSessionToken();

  assert.match(first, /^[a-f0-9]{64}$/);
  assert.match(second, /^[a-f0-9]{64}$/);
  assert.notEqual(first, second);
  assert.notEqual(first, loadRoomIdentityId());
});
