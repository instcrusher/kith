import assert from "node:assert/strict";
import test from "node:test";
import { assignRoomDisplayNames } from "./display-names.ts";

test("assigns base, base1, and base2 to duplicate names", () => {
  const names = assignRoomDisplayNames([
    { id: "peer-c", name: "user" },
    { id: "peer-a", name: "user" },
    { id: "peer-b", name: "user" },
  ]);

  assert.deepEqual([...names.entries()], [
    ["peer-a", "user"],
    ["peer-b", "user1"],
    ["peer-c", "user2"],
  ]);
});

test("is independent of roster input order", () => {
  const first = assignRoomDisplayNames([
    { id: "peer-b", name: "Sam" },
    { id: "peer-a", name: "Sam" },
    { id: "peer-c", name: "Lee" },
  ]);
  const second = assignRoomDisplayNames([
    { id: "peer-c", name: "Lee" },
    { id: "peer-a", name: "Sam" },
    { id: "peer-b", name: "Sam" },
  ]);

  assert.deepEqual([...first.entries()], [...second.entries()]);
});

test("compares duplicate names without case sensitivity", () => {
  const names = assignRoomDisplayNames([
    { id: "peer-a", name: "Sage" },
    { id: "peer-b", name: "sage" },
  ]);

  assert.equal(names.get("peer-a"), "Sage");
  assert.equal(names.get("peer-b"), "sage1");
});

test("does not take a distinct participant's existing suffixed name", () => {
  const names = assignRoomDisplayNames([
    { id: "peer-a", name: "User" },
    { id: "peer-b", name: "User" },
    { id: "peer-c", name: "User1" },
  ]);

  assert.equal(names.get("peer-a"), "User");
  assert.equal(names.get("peer-b"), "User2");
  assert.equal(names.get("peer-c"), "User1");
});

test("uses Guest for blank names and keeps the fallback unique", () => {
  const names = assignRoomDisplayNames([
    { id: "peer-a", name: " " },
    { id: "peer-b", name: "Guest" },
  ]);

  assert.equal(names.get("peer-a"), "Guest");
  assert.equal(names.get("peer-b"), "Guest1");
});
