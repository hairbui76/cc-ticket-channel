import { expect, test } from "bun:test";
import { describeError } from "./describe-error";

test("class, Postgres code and message; secrets redacted", () => {
  class PostgresError extends Error {}
  const error = Object.assign(new PostgresError("bad postgres://u:pw@h/db token=abc https://x/bot123456:AAH7xk2Qw9ZpLmN3vB8cT5yRu1eIoPaSdFg/y"), { code: "57P01" });
  const text = describeError(error);
  expect(text).toStartWith("PostgresError 57P01: ");
  for (const secret of ["pw@", "token=abc", "AAH7xk2Qw9ZpLmN3vB8cT5yRu1eIoPaSdFg"]) expect(text).not.toContain(secret);
  expect(describeError("x")).toBe("Unknown error");
});
