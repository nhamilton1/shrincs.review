// SimilarTexts must give exactly the answers a loop over `similar` gives: it only skips comparisons that cannot match.
import { describe, expect, it } from "vitest";
import { SimilarTexts, similar } from "../src/follow-ups.ts";
import { DEFAULT_FOLLOW_UP_POLICY } from "../src/follow-ups.ts";

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["verify", "whether", "wots", "fors", "chain", "address", "height", "tree", "hash", "seed", "node", "leaf", "index", "sign", "check", "of", "to", "in", "a", "Ünïcode", "x25519", "tweak"];

function texts(n: number, rand: () => number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = rand();
    if (out.length && r < 0.25) {
      // A near copy of an earlier text: one word dropped, added or changed, or only case and punctuation changed.
      const words = (out[Math.floor(rand() * out.length)] as string).split(" ");
      const k = Math.floor(rand() * words.length);
      const how = rand();
      if (how < 0.25) words.splice(k, 1);
      else if (how < 0.5) words.splice(k, 0, WORDS[Math.floor(rand() * WORDS.length)] as string);
      else if (how < 0.75) words[k] = WORDS[Math.floor(rand() * WORDS.length)] as string;
      else words[k] = `${(words[k] ?? "").toUpperCase()}!!`;
      out.push(words.join(" "));
    } else {
      const len = r < 0.3 ? Math.floor(rand() * 3) : 3 + Math.floor(rand() * 12);
      out.push(Array.from({ length: len }, () => WORDS[Math.floor(rand() * WORDS.length)] as string).join(" "));
    }
  }
  return out;
}

describe("SimilarTexts", () => {
  for (const policy of [
    DEFAULT_FOLLOW_UP_POLICY,
    { ...DEFAULT_FOLLOW_UP_POLICY, similarity: 0.5, min_tokens: 1 },
    { ...DEFAULT_FOLLOW_UP_POLICY, similarity: 1, min_tokens: 2 },
    { ...DEFAULT_FOLLOW_UP_POLICY, similarity: 0.34, min_tokens: 4 },
    // No usable threshold or minimum: every text is compared.
    { ...DEFAULT_FOLLOW_UP_POLICY, similarity: 0, min_tokens: 3 },
    { ...DEFAULT_FOLLOW_UP_POLICY, similarity: 0.8, min_tokens: 0 },
  ]) {
    it(`matches a loop over similar() (similarity ${policy.similarity}, min_tokens ${policy.min_tokens})`, () => {
      const rand = rng(20261213 + Math.round(policy.similarity * 100) + policy.min_tokens);
      const stored = texts(400, rand);
      const queries = [...texts(150, rand), ...stored.slice(0, 50), "", "  ", "a of to"];
      const index = new SimilarTexts(policy);
      // Two texts per owner, as a lead has a title and a hypothesis.
      stored.forEach((t, i) => index.add(Math.floor(i / 2), t));
      let matches = 0;
      for (const q of queries) {
        const want = new Set<number>();
        stored.forEach((t, i) => {
          if (similar(t, q, policy)) want.add(Math.floor(i / 2));
        });
        matches += want.size;
        expect([...index.ownersOfSimilar(q)].sort((a, b) => a - b), JSON.stringify(q)).toEqual([...want].sort((a, b) => a - b));
      }
      // The comparison means something only if there are matches to find.
      expect(matches).toBeGreaterThan(20);
    });
  }

  it("finds texts added after earlier queries", () => {
    const index = new SimilarTexts();
    expect(index.ownersOfSimilar("check the chain hash at every height").size).toBe(0);
    index.add(7, "Check the chain hash at every height.");
    index.add(9, "check the chain hash at every tree height");
    index.add(11, "something else entirely about seeds");
    expect([...index.ownersOfSimilar("check the chain hash at every height")].sort()).toEqual([7, 9]);
  });

  it("checks exact overlap at the threshold even when token IDs collide modulo 64", () => {
    const index = new SimilarTexts();
    const words = Array.from({ length: 128 }, (_, i) => `word${i}`);
    index.add(0, words.join(" ")); // Intern contiguous IDs across both halves of the mask.
    const query = words.slice(26, 36).join(" ");
    index.add(1, words.slice(90, 99).concat("word35").join(" ")); // Same bits, just one shared token.
    index.add(2, words.slice(26, 34).join(" ")); // 8/10 exactly.
    index.add(3, words.slice(26, 33).join(" "));
    index.add(4, `${query} word54 word55 word56`);
    index.add(5, `${query} word54 word55`);
    expect([...index.ownersOfSimilar(query)].sort()).toEqual([2, 5]);
    expect([...index.ownersOfSimilar(`${query} unseen`)].sort()).toEqual([]);
  });
});
