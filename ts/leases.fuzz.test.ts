import { expect, test } from "bun:test";
import { globsOverlap, normalizeGlob, PATH_MAX } from "./leases";

const SEGMENTS = ["a", "b", "ab", ".x", "aa", "ba", "bb", "abb"];
const PATTERNS = ["a", "b", "ab", ".x", "*", "?", "**", "a*", "*b", "a?", "a*b", "*a*", "*b*"];
const MAX_DEPTH = 4;
const PAIR_COUNT = 8192;
const SEED = 0x29a534e7;

function pathsThrough(depth: number): string[][] {
  const paths: string[][] = [[]];
  let level: string[][] = paths.slice();
  for (let length = 1; length <= depth; length++) {
    level = level.flatMap(path => SEGMENTS.map(segment => [...path, segment]));
    paths.push(...level);
  }
  return paths;
}

// The reference only needs the meaning of valid raw patterns. It neither calls normalizeGlob
// nor mirrors its canonical form: consecutive ** segments are left as separate wildcards.
function compileReference(raw: string): (path: readonly string[]) => boolean {
  const parts = raw.split("/").filter(part => part !== "." && part !== "");
  if (raw.endsWith("/")) parts.push("**");
  const patterns = parts.map(part => {
    if (part === "**") return null;
    const body = [...part].map(char => {
      if (char === "*") return ".*";
      if (char === "?") return ".";
      return char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }).join("");
    return new RegExp(`^${body}$`, "u");
  });

  return path => {
    function matches(patternIndex: number, pathIndex: number): boolean {
      if (patternIndex === patterns.length) return pathIndex === path.length;
      const pattern = patterns[patternIndex];
      if (pattern === null) {
        for (let end = pathIndex; end <= path.length; end++) {
          if (matches(patternIndex + 1, end)) return true;
        }
        return false;
      }
      return pathIndex < path.length && pattern.test(path[pathIndex]) && matches(patternIndex + 1, pathIndex + 1);
    }
    return matches(0, 0);
  };
}

function randomGlobs(seed: number) {
  let state = seed;
  function draw(bound: number): number {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % bound;
  }
  return () => {
    const parts = Array.from({ length: 1 + draw(MAX_DEPTH) }, () => PATTERNS[draw(PATTERNS.length)]);
    if (draw(3) === 0) parts.unshift(".");
    if (draw(5) === 0) parts.splice(1 + draw(parts.length), 0, ".");
    return parts.join("/") + (draw(3) === 0 ? "/" : "");
  };
}

test("seeded glob pairs include every overlap witnessed by the bounded reference", () => {
  const start = performance.now();
  const paths = pathsThrough(MAX_DEPTH);
  const nextGlob = randomGlobs(SEED);
  const cache = new Map<string, Uint8Array>();
  function matchesFor(glob: string): Uint8Array {
    let mask = cache.get(glob);
    if (!mask) {
      const matches = compileReference(glob);
      mask = Uint8Array.from(paths, path => Number(matches(path)));
      cache.set(glob, mask);
    }
    return mask;
  }

  let witnessed = 0;
  let boundedFalsePositives = 0;
  for (let index = 0; index < PAIR_COUNT; index++) {
    const left = nextGlob();
    const right = nextGlob();
    const leftNormalized = normalizeGlob(left);
    const rightNormalized = normalizeGlob(right);
    for (const [raw, normalized] of [[left, leftNormalized], [right, rightNormalized]]) {
      expect({ raw, value: normalizeGlob(normalized) }).toEqual({ raw, value: normalized });
      expect({ raw, universal: globsOverlap("**", raw) }).toEqual({ raw, universal: true });
    }

    const overlap = globsOverlap(left, right);
    expect({ left, right, overlap: globsOverlap(leftNormalized, rightNormalized) }).toEqual({ left, right, overlap });

    const leftMatches = matchesFor(left);
    const rightMatches = matchesFor(right);
    const witness = leftMatches.findIndex((matches, pathIndex) => matches === 1 && rightMatches[pathIndex] === 1);
    if (witness >= 0) {
      witnessed++;
      expect({ left, right, witness: paths[witness].join("/") || "<root>", overlap })
        .toEqual({ left, right, witness: paths[witness].join("/") || "<root>", overlap: true });
    } else if (overlap) {
      boundedFalsePositives++;
    }
  }

  const negatives = PAIR_COUNT - witnessed;
  expect(witnessed).toBeGreaterThan(0);
  expect(negatives).toBeGreaterThan(0);
  const rate = (100 * boundedFalsePositives / negatives).toFixed(2);
  console.log(`Lease overlap seed 0x${SEED.toString(16)}, ${PAIR_COUNT} pairs, ${paths.length} paths. `
    + `${witnessed} witnessed overlaps and ${boundedFalsePositives}/${negatives} bounded false positives (${rate}%). `
    + `Fuzz runtime ${Math.round(performance.now() - start)} ms.`);
}, 20_000);

test.each([
  ["a/**/b", "a/b", "a/b"],
  ["**", "./a?/b/", "ab/b"],
  ["*.ts", "**/*.ts", "a.ts"],
  ["a*b", "ab", "ab"],
  ["?", "*", "a"],
  ["ts/*", "ts/x/**", "ts/x"],
  ["*a*", "*b*", "ab"],
  ["dashboard/**", "dashboard", "dashboard"],
])("%s overlaps %s (witness %s)", (left, right, witness) => {
  expect(compileReference(left)(witness.split("/"))).toBe(true);
  expect(compileReference(right)(witness.split("/"))).toBe(true);
  expect(globsOverlap(left, right)).toBe(true);
  expect(globsOverlap(right, left)).toBe(true);
});

test.failing("a 199-character directory glob must round-trip if accepted", () => {
  const raw = "a".repeat(PATH_MAX - 2) + "/";
  let normalized: string;
  try {
    normalized = normalizeGlob(raw);
  } catch {
    // Rejecting an input whose normalized form exceeds the limit is also consistent.
    return;
  }
  const check = (action: () => string | boolean) => {
    try { return action(); }
    catch (error) { return String(error); }
  };
  expect([check(() => normalizeGlob(normalized)), check(() => globsOverlap(normalized, "**"))])
    .toEqual([normalized, globsOverlap(raw, "**")]);
});
