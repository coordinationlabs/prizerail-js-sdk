import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashEntrant, summary, verifyDraw, wasEntered } from "../src/index.js";
import * as script from "../src/verify-draw.mjs";
import {
  type EntrantRow,
  entrantsRoot,
  show,
  verifyProof,
  winnerHash,
} from "../src/verify-draw.mjs";

// Runtime exports of the verify script that its .d.mts doesn't declare.
type Rolled = { randomValue: string; roll: number; tier: number };
const helpers = script as unknown as {
  selectWinners(
    entropy: string,
    campaignId: string,
    drawingNumber: number,
    list: [string, number][],
    winnerCount: number,
    repeat?: boolean
  ): { entrantIndex: number; selectionValue: string; pick: number }[];
  winnerRandomValue(
    entropy: string,
    campaignId: string,
    drawingNumber: number,
    position: number,
    denominator: number
  ): string;
  rollFor(randomValue: string, denominator: number): number;
  tierForRoll(tiers: { weight: number }[], roll: number): number;
  applyTopTierRule(rolled: Rolled[]): number[];
};

const ENTROPY = `0x${"5a".repeat(32)}`;
const TIERS = [
  { amountCents: 10_000, weight: 1 },
  { amountCents: 500, weight: 9 },
  { amountCents: 100, weight: 90 },
];

/**
 * An honest draw over `ids` (weights 1, 2, 3, ...), built with the script's
 * own math, so verifyProof should pass it unchanged.
 */
function honestDraw(ids: string[], winnersRequested: number, repeat: boolean) {
  const campaignId = "repeat-test";
  const drawingNumber = 3;
  const entrants: EntrantRow[] = ids.map((id, i) => [i, winnerHash(id), i + 1]);
  const list = entrants.map(([, hash, weight]): [string, number] => [
    hash,
    weight,
  ]);
  const slots = repeat
    ? winnersRequested
    : Math.min(winnersRequested, ids.length);
  const picks = helpers.selectWinners(
    ENTROPY,
    campaignId,
    drawingNumber,
    list,
    slots,
    repeat
  );
  const rolled = picks.map((_, position) => {
    const randomValue = helpers.winnerRandomValue(
      ENTROPY,
      campaignId,
      drawingNumber,
      position,
      100
    );
    const roll = helpers.rollFor(randomValue, 100);
    return { randomValue, roll, tier: helpers.tierForRoll(TIERS, roll) };
  });
  const tiers = helpers.applyTopTierRule(rolled);
  const proof = {
    format: "prizerail-draw-proof/3",
    campaign: { id: campaignId, name: "Repeat test" },
    drawing: { id: "d", number: drawingNumber, drawAt: "2026-11-05T00:00:00Z" },
    entrantList: {
      root: entrantsRoot(list),
      count: ids.length,
      totalWeight: list.reduce((n, [, w]) => n + w, 0),
      winnersRequested,
      repeatWinners: repeat,
      lockedAt: "2026-11-04T23:55:00Z",
    },
    entropy: {
      provider: "mock",
      value: ENTROPY,
      revealedAt: "2026-11-05T00:00:05Z",
    },
    prizeTable: { denominator: 100, tiers: TIERS },
    results: picks.map((p, position) => ({
      position,
      winner: ids[p.entrantIndex],
      entrantPosition: p.entrantIndex,
      selectionValue: p.selectionValue,
      pick: p.pick,
      randomValue: rolled[position].randomValue,
      roll: rolled[position].roll,
      amountCents: TIERS[tiers[position]].amountCents,
    })),
  };
  return { proof, entrants };
}

const failures = (proof: unknown, entrants: EntrantRow[]) =>
  verifyProof(proof, entrants).filter(c => c.ok === false);

describe("hashEntrant", () => {
  it("matches Node's createHmac", async () => {
    const key = "test-key-not-a-secret";
    for (const id of ["1042", 1042, "user-é"]) {
      expect(await hashEntrant(id, key)).toBe(
        createHmac("sha256", key).update(String(id)).digest("hex")
      );
    }
  });

  it("needs a key", async () => {
    await expect(hashEntrant("1", "")).rejects.toThrow("secret key");
  });
});

describe("wasEntered", () => {
  it("finds an entrant by the hash of their id", () => {
    const rows: [number, string, number][] = [
      [0, winnerHash("alice"), 1],
      [1, winnerHash("bob").toUpperCase().replace("0X", "0x"), 3],
    ];
    expect(wasEntered("bob", rows)).toEqual({
      index: 1,
      entries: 3,
    });
    expect(wasEntered("carol", rows)).toBeNull();
  });
});

describe("verifyDraw", () => {
  it("fails a malformed proof instead of throwing", async () => {
    const result = await verifyDraw({
      format: "prizerail-draw-proof/3",
      campaign: { id: "c", name: "C" },
      drawing: { id: "d", number: 1, drawAt: "2026-10-19T00:00:00Z" },
    } as never);
    expect(result.ok).toBe(false);
  });

  it("reads the entrant list with the fetch it's given", async () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({
          format: "prizerail-entrants/2",
          page: 1,
          pages: 1,
          entrants: [],
          next: null,
        })
      );
    }) as unknown as typeof globalThis.fetch;
    await verifyDraw(
      {
        format: "prizerail-draw-proof/3",
        campaign: { id: "c", name: "C" },
        drawing: { id: "d", number: 1, drawAt: "2026-10-19T00:00:00Z" },
        entrantList: {
          url: "entrants.json",
          root: "0x",
          count: 0,
          totalWeight: 0,
          winnersRequested: 1,
          lockedAt: null,
        },
      },
      { proofUrl: "https://pr.test/campaigns/c/draws/d/proof.json", fetch }
    );
    expect(urls).toEqual(["https://pr.test/campaigns/c/draws/d/entrants.json"]);
  });

  it("reads an entrant list it's given even when the proof has no link", async () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({
          format: "prizerail-entrants/2",
          page: 1,
          pages: 1,
          entrants: [],
          next: null,
        })
      );
    }) as unknown as typeof globalThis.fetch;
    await verifyDraw(
      {
        format: "prizerail-draw-proof/3",
        campaign: { id: "c", name: "C" },
        drawing: { id: "d", number: 1, drawAt: "2026-10-19T00:00:00Z" },
      },
      { entrants: "https://pr.test/list.json", fetch }
    );
    expect(urls).toEqual(["https://pr.test/list.json"]);
  });

  /** A proof that names a Base draw's two transactions. */
  const onchainProof = {
    format: "prizerail-draw-proof/3",
    campaign: { id: "c", name: "C" },
    drawing: { id: "d", number: 1, drawAt: "2026-10-19T00:00:00Z" },
    entropy: {
      provider: "pyth",
      chain: {
        network: "base",
        contract: "0xa3aE747d1De8F26243cA979C1bd0E28779fBeB48",
        requestTx: `0x${"11".repeat(32)}`,
        fulfilTx: `0x${"22".repeat(32)}`,
        sequenceNumber: "7",
      },
    },
  };

  it("reads the chain from the script's own endpoints, with the fetch it's given", async () => {
    const hosts = new Set<string>();
    const fetch = (async (url: string, init?: RequestInit) => {
      expect(init?.method).toBe("POST");
      hosts.add(new URL(String(url)).host);
      throw new Error("offline");
    }) as unknown as typeof globalThis.fetch;
    // An unreachable chain never throws: the checks carry on without it.
    const result = await verifyDraw(onchainProof, { fetch });
    expect(result.checks.length).toBeGreaterThan(0);
    expect(hosts.has("mainnet.base.org")).toBe(true);
    expect(hosts.size).toBeGreaterThan(1);
  });

  it("asks only the endpoint passed as rpc", async () => {
    const urls = new Set<string>();
    const fetch = (async (url: string) => {
      urls.add(String(url));
      throw new Error("offline");
    }) as unknown as typeof globalThis.fetch;
    await verifyDraw(onchainProof, { fetch, rpc: "https://rpc.test/key" });
    expect([...urls]).toEqual(["https://rpc.test/key"]);
  });
});

describe("verifyProof with repeat winners", () => {
  const ids = ["ana", "ben", "cy", "dee", "eli"];

  it("passes a draw that fills more slots than there are entrants", () => {
    const { proof, entrants } = honestDraw(ids, 40, true);
    expect(proof.results).toHaveLength(40);
    const winners = proof.results.map(r => r.winner);
    expect(new Set(winners).size).toBeLessThan(winners.length);
    expect(failures(proof, entrants)).toEqual([]);
  });

  it("fails a repeat-winners proof cut down to one slot per entrant", () => {
    const { proof, entrants } = honestDraw(ids, 40, true);
    const cut = { ...proof, results: proof.results.slice(0, ids.length) };
    expect(failures(cut, entrants).length).toBeGreaterThan(0);
  });

  it("fails the same picks checked as a once-per-draw draw", () => {
    const { proof, entrants } = honestDraw(ids, 4, true);
    const flipped = {
      ...proof,
      entrantList: { ...proof.entrantList, repeatWinners: false },
    };
    expect(failures(proof, entrants)).toEqual([]);
    expect(failures(flipped, entrants).length).toBeGreaterThan(0);
  });

  it("still checks older proofs with no repeatWinners field once per draw", () => {
    const { proof, entrants } = honestDraw(ids, 8, false);
    expect(proof.results).toHaveLength(ids.length);
    const { repeatWinners: _, ...older } = proof.entrantList;
    expect(failures({ ...proof, entrantList: older }, entrants)).toEqual([]);
  });
});

describe("verifyProof with missing or malformed values", () => {
  const ids = ["ana", "bo", "cy", "di", "ed"];
  const LOCK = "The list was locked before the random value was revealed";
  type Mutable = Record<string, any>;
  const failedAfter = (edit: (p: Mutable) => void) => {
    const { proof, entrants } = honestDraw(ids, 3, false);
    const p = structuredClone(proof) as Mutable;
    edit(p);
    let failed: { label: string; detail?: string }[] = [];
    expect(() => {
      failed = failures(p, entrants);
    }).not.toThrow();
    return failed;
  };

  it("passes the honest draw, lock-before-reveal check included", () => {
    const { proof, entrants } = honestDraw(ids, 3, false);
    const checks = verifyProof(proof, entrants);
    expect(checks.filter(c => c.ok === false)).toEqual([]);
    expect(checks.find(c => c.label === LOCK)?.ok).toBe(true);
  });

  it.each([
    [
      "a missing reveal time",
      "entropy.revealedAt is missing or isn't a time",
      (p: Mutable) => {
        delete p.entropy.revealedAt;
      },
    ],
    [
      "a null lock time",
      "entrantList.lockedAt is missing or isn't a time",
      (p: Mutable) => {
        p.entrantList.lockedAt = null;
      },
    ],
    [
      "a lock time that isn't a string",
      "entrantList.lockedAt is missing or isn't a time",
      (p: Mutable) => {
        p.entrantList.lockedAt = true;
      },
    ],
    [
      "a lock time that isn't ISO",
      "entrantList.lockedAt is missing or isn't a time",
      (p: Mutable) => {
        p.entrantList.lockedAt = "0";
      },
    ],
    [
      "a lock time without a zone",
      "entrantList.lockedAt is missing or isn't a time",
      (p: Mutable) => {
        p.entrantList.lockedAt = "2026-11-04T23:55:00";
      },
    ],
    [
      "a lock date that doesn't exist",
      "entrantList.lockedAt is missing or isn't a time",
      (p: Mutable) => {
        p.entrantList.lockedAt = "2026-02-30T00:00:00Z";
      },
    ],
    [
      "words the legacy date parser reads as times",
      "entrantList.lockedAt is missing or isn't a time",
      (p: Mutable) => {
        p.entrantList.lockedAt = "foo 1";
        p.entropy.revealedAt = "foo 2";
      },
    ],
    [
      "a list locked after the reveal",
      "by Prizerail's own timestamps",
      (p: Mutable) => {
        p.entrantList.lockedAt = "2026-11-05T01:00:00Z";
      },
    ],
  ])("fails the lock-before-reveal check for %s", (_, detail, edit) => {
    const failed = failedAfter(edit);
    expect(failed.map(c => c.label)).toEqual([LOCK]);
    expect(failed[0].detail).toBe(detail);
  });

  it.each([
    ["a winner", (p: Mutable) => (p.results[0].winner = { toString: 1 })],
    ["a position", (p: Mutable) => (p.results[0].position = { toString: 1 })],
    [
      "a tier weight",
      (p: Mutable) => (p.prizeTable.tiers[0].weight = { toString: 1 }),
    ],
    [
      "a denominator",
      (p: Mutable) => (p.prizeTable.denominator = { toString: 1 }),
    ],
    ["a lock time", (p: Mutable) => (p.entrantList.lockedAt = { toString: 1 })],
    [
      "a format, with a bad campaign id",
      (p: Mutable) => {
        p.format = { toString: 1 };
        p.campaign.id = 5;
      },
    ],
    [
      "a format, with no entrant list",
      (p: Mutable) => {
        p.format = { toString: 1 };
        p.entrantList = null;
      },
    ],
  ])("fails %s that can't be turned into text, without throwing", (_, edit) => {
    expect(failedAfter(edit).length).toBeGreaterThan(0);
  });

  it("escapes control characters, so a proof can't print a fake result", () => {
    expect(show("ok\u001b[8m\n\u009bx")).toBe("ok\\u001b[8m\\u000a\\u009bx");
    expect(show("Ünïcödé ✓")).toBe("Ünïcödé ✓");
  });

  it("fails a proof that is null, without throwing", async () => {
    const result = await verifyDraw(
      null as unknown as Parameters<typeof verifyDraw>[0]
    );
    expect(result.checks.filter(c => c.ok === false).length).toBeGreaterThan(0);
  });

  it("fails a repeat-winners setting that isn't true or false", () => {
    const failed = failedAfter(p => {
      p.entrantList.repeatWinners = "true";
    });
    expect(failed.map(c => c.detail).join("\n")).toContain(
      "entrantList.repeatWinners isn't true or false"
    );
  });

  it("fails an entrant list that isn't a list, without throwing", () => {
    const { proof } = honestDraw(ids, 3, false);
    for (const bad of [{}, "x"]) {
      const labels = verifyProof(proof, bad as unknown as EntrantRow[])
        .filter(c => c.ok === false)
        .map(c => c.label);
      expect(labels).toContain("Entrant list loaded");
    }
  });
});

describe("summary", () => {
  const ok = { ok: true, label: "a" };
  const bad = { ok: false, label: "b" };
  const note = { ok: null, label: "c" };
  it("counts the checks that passed, failed and noted", () => {
    expect(summary([ok, ok, ok])).toBe(
      "All 3 checks passed. Every result follows from the inputs."
    );
    expect(summary([ok])).toBe(
      "1 check passed. Every result follows from the inputs."
    );
    expect(summary([ok, bad, bad, note])).toBe(
      "2 of 3 checks failed. Read the note (i) for what this run couldn't settle."
    );
    expect(summary([ok, note, note])).toContain("Read the 2 notes (i)");
    expect(summary([])).toBe("No checks ran.");
  });
});
