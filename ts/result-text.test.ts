import { expect, test } from "bun:test";
import { sanitizeResultText } from "./result-text";

test("sanitizeResultText strips NUL and lone surrogates, keeps storable text, and a code point cap never leaves a lone surrogate", () => {
  expect(sanitizeResultText("a\0b")).toBe("ab");
  expect(sanitizeResultText("x\uD800y\uDC00")).toBe("x�y�");
  expect(sanitizeResultText("\uD800\0\uDC00")).toBe("��");
  const ok = "héllo 😀 日本\n";
  expect(sanitizeResultText(ok)).toBe(ok);
  const capped = Array.from(sanitizeResultText("a😀".repeat(10))).slice(0, 4).join("");
  expect(capped).toBe("a😀a😀");
  expect(/[\uD800-\uDFFF]/u.test(capped.replace(/\p{Extended_Pictographic}/gu, ""))).toBe(false);
});
