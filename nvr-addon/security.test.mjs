import assert from "node:assert/strict";
import test from "node:test";

const SUPERVISOR_IP = "172.30.32.2";

function isAllowedAddress(address) {
  if (!address) return false;

  const normalized = address.startsWith("::ffff:") ? address.slice(7) : address;

  return normalized === SUPERVISOR_IP;
}

test("security: accepts Home Assistant Supervisor address", () => {
  assert.equal(isAllowedAddress("172.30.32.2"), true);
});

test("security: accepts IPv4-mapped Supervisor address", () => {
  assert.equal(isAllowedAddress("::ffff:172.30.32.2"), true);
});

test("security: rejects localhost", () => {
  assert.equal(isAllowedAddress("127.0.0.1"), false);
});

test("security: rejects other network addresses", () => {
  assert.equal(isAllowedAddress("192.168.2.61"), false);
  assert.equal(isAllowedAddress("172.30.32.3"), false);
});

test("security: rejects missing addresses", () => {
  assert.equal(isAllowedAddress(undefined), false);
  assert.equal(isAllowedAddress(""), false);
});
