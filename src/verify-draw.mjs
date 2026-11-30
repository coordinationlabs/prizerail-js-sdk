#!/usr/bin/env node
/**
 * Prizerail draw verifier. Checks a draw's proof without trusting Prizerail's
 * servers: it recomputes every number from the proof's inputs and reports any
 * that don't match.
 *
 *   node verify-draw.mjs <proof.json file or link>
 *
 * Needs Node.js 18 or later and nothing else. The hashing is written out
 * below so there's nothing to install; it checks itself against published
 * keccak256 test values before it runs. To cross-check with a library you
 * already trust, viem's keccak256 and encodeAbiParameters give the same
 * results.
 *
 * What it checks, in the order a draw happens. It's the same math the
 * Prizerail contract runs onchain:
 *
 * 1. The prize table's rolls add up: tier weights sum to the denominator,
 *    tiers run top prize first, and each threshold is the running total.
 * 2. The entrant list's root: an OpenZeppelin StandardMerkleTree over
 *    (uint256 index, bytes32 keccak256(bytes(entrantId)), uint64 weight).
 *    The tree sorts its leaves, so the root is a commitment to the set of
 *    entries, and the index is the only order: rows are sorted by index,
 *    and the indices must run exactly 0 to count - 1. A shuffled list gives
 *    the same root and the same winners.
 * 3. Each winner slot j's selection value: the first
 *    keccak256(abi.encode(bytes32 entropy, bytes32 campaignId,
 *    uint64 drawingNumber, bytes32 "prizerail.entrant", uint256 j, uint256 k))
 *    at or above 2^256 mod the weight of the entrants not picked yet. The
 *    pick is that value mod the same weight, and the winner is the entrant
 *    whose range holds it, counting the ones still in, in index order. They
 *    sit out later slots, unless the proof's entrantList.repeatWinners is
 *    true: then nobody sits out, and one entrant can fill several slots.
 * 4. Each winner's ID hashes to the entry the pick landed on.
 * 5. Each winner's random value is the first
 *    keccak256(abi.encode(bytes32 entropy, bytes32 campaignId,
 *    uint64 drawingNumber, uint256 position, uint256 k)) for k = 0, 1, …
 *    that is at least 2^256 mod denominator. The campaign ID is ASCII,
 *    right-padded to 32 bytes. In practice k is always 0.
 * 6. Their roll is random value mod denominator, 0 to denominator - 1.
 * 7. The prize is the first tier whose threshold is above the roll.
 * 8. The top prize is won at most once per draw. If two or more winners roll
 *    it, the one with the lowest random value keeps it and the others get
 *    the second prize. Only the top tier works this way.
 *
 * It also checks, by Prizerail's own timestamps, that the entrant list was
 * locked (entrantList.lockedAt) before the random value was revealed
 * (entropy.revealedAt). Both are required, as UTC times like
 * 2026-11-05T00:00:00.000Z.
 *
 * For a draw whose random value came from Pyth, it then reads the chain
 * itself: the two transactions the proof names, from public Base endpoints
 * that need no key. It checks that the Prizerail contract recorded the
 * list's root and the prize table when it asked Pyth, that Pyth Entropy
 * delivered the random value in a later block, and that the contract worked
 * out the same prizes. The contract and Pyth addresses are fixed in this
 * file, so a proof can't name its own. Two endpoints are read and have to
 * agree. If only one answers, an i line says nothing was compared with it,
 * and an endpoint that has no such transaction fails the draw unless two
 * others report it. To use an endpoint of your own instead:
 *
 *   node verify-draw.mjs <proof.json> --rpc https://your-base-endpoint
 *
 * The list comes from the proof's entrantList.url, in pages, or a file:
 *
 *   node verify-draw.mjs <proof.json> [entrants.json file or link]
 *
 * Note: Python's hashlib.sha3_256 is NOT keccak256. They pad differently and
 * give different hashes, so a check written with it will always fail.
 */

/* ---------- keccak256 ---------- */

const MASK = (1n << 64n) - 1n;

const ROUND_CONSTANTS = [
  0x0000000000000001n,
  0x0000000000008082n,
  0x800000000000808an,
  0x8000000080008000n,
  0x000000000000808bn,
  0x0000000080000001n,
  0x8000000080008081n,
  0x8000000000008009n,
  0x000000000000008an,
  0x0000000000000088n,
  0x0000000080008009n,
  0x000000008000000an,
  0x000000008000808bn,
  0x800000000000008bn,
  0x8000000000008089n,
  0x8000000000008003n,
  0x8000000000008002n,
  0x8000000000000080n,
  0x000000000000800an,
  0x800000008000000an,
  0x8000000080008081n,
  0x8000000000008080n,
  0x0000000080000001n,
  0x8000000080008008n,
];

// Rotation for lane (x, y), indexed x + 5y.
const ROTATIONS = [
  0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18,
  2, 61, 56, 14,
];

const rotl = (lane, n) =>
  n === 0 ? lane : ((lane << BigInt(n)) | (lane >> BigInt(64 - n))) & MASK;

function keccakF(state) {
  for (const rc of ROUND_CONSTANTS) {
    // Theta
    const c = [0, 1, 2, 3, 4].map(
      x =>
        state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20]
    );
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) state[x + y] ^= d;
    }
    // Rho and pi
    const b = new Array(25);
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(
          state[x + 5 * y],
          ROTATIONS[x + 5 * y]
        );
      }
    }
    // Chi
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) {
        state[x + y] =
          b[x + y] ^ (~b[((x + 1) % 5) + y] & MASK & b[((x + 2) % 5) + y]);
      }
    }
    // Iota
    state[0] ^= rc;
  }
}

/** keccak256 as Ethereum and Solidity use it. Bytes in, 0x hex out. */
export function keccak256(bytes) {
  const rate = 136;
  // Keccak padding: 0x01, zeros, then 0x80 on the last byte of the block.
  const padded = new Uint8Array(Math.floor(bytes.length / rate) * rate + rate);
  padded.set(bytes);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const state = new Array(25).fill(0n);
  for (let block = 0; block < padded.length; block += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let j = 7; j >= 0; j--) {
        lane = (lane << 8n) | BigInt(padded[block + i * 8 + j]);
      }
      state[i] ^= lane;
    }
    keccakF(state);
  }
  let hex = "0x";
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 8; j++) {
      hex += Number((state[i] >> BigInt(8 * j)) & 0xffn)
        .toString(16)
        .padStart(2, "0");
    }
  }
  return hex;
}

/* ---------- ABI encoding, as Solidity's abi.encode ---------- */

function word(value) {
  const out = new Uint8Array(32);
  let v = BigInt(value);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function hexBytes(hex) {
  if (!/^0x[0-9a-fA-F]*$/.test(hex) || hex.length % 2) {
    throw new Error(`not hex: ${hex}`);
  }
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  }
  return out;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** keccak256(bytes(winner)): how the contract takes each winner. */
export function winnerHash(winner) {
  return keccak256(new TextEncoder().encode(winner));
}

/** A campaign ID as bytes32: ASCII, right-padded. */
export function campaignIdBytes32(campaignId) {
  if (!/^[\x20-\x7e]{1,32}$/.test(campaignId)) {
    throw new Error(`campaign ID ${campaignId} isn't 1 to 32 ASCII characters`);
  }
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode(campaignId));
  return out;
}

/**
 * The first keccak256(abi.encode(bytes32 entropy, bytes32 campaignId,
 * uint64 drawingNumber, uint256 position, uint256 k)) at or above
 * 2^256 mod denominator.
 */
export function winnerRandomValue(
  entropy,
  campaignId,
  drawingNumber,
  position,
  denominator
) {
  const entropyBytes = hexBytes(entropy);
  if (entropyBytes.length !== 32) throw new Error("entropy must be 32 bytes");
  const threshold = (1n << 256n) % BigInt(denominator);
  const id = campaignIdBytes32(campaignId);
  for (let k = 0n; ; k++) {
    const r = keccak256(
      concat([entropyBytes, id, word(drawingNumber), word(position), word(k)])
    );
    if (BigInt(r) >= threshold) return r;
  }
}

/** random value mod denominator, 0 to denominator - 1 */
export function rollFor(randomValue, denominator) {
  return Number(BigInt(randomValue) % BigInt(denominator));
}

/** Index of the first tier, top prize first, whose threshold is above `roll`. */
export function tierForRoll(tiers, roll) {
  let threshold = 0;
  for (const [i, tier] of tiers.entries()) {
    threshold += tier.weight;
    if (roll < threshold) return i;
  }
  return -1;
}

/* ---------- Entrant list ---------- */

const HASH = /^0x[0-9a-fA-F]{64}$/;
const MAX_WEIGHT = 2 ** 32 - 1;
/** /2 rows carry their index. /1 rows didn't. */
const ENTRANTS_FORMATS = ["prizerail-entrants/1", "prizerail-entrants/2"];
/** More pages than any list has: 100,000 entrants at 20,000 a page is 5. */
const MAX_PAGES = 1000;

/** "prizerail.entrant", ASCII, right-padded to 32 bytes. */
const ENTRANT_TAG = (() => {
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode("prizerail.entrant"));
  return out;
})();

const compareHex = (a, b) => {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

/** OpenZeppelin's sorted-pair hash. */
const hashPair = (a, b) =>
  keccak256(
    concat(
      compareHex(a, b) < 0
        ? [hexBytes(a), hexBytes(b)]
        : [hexBytes(b), hexBytes(a)]
    )
  );

/**
 * OpenZeppelin's standard leaf for entry `position`:
 * keccak256(keccak256(abi.encode(uint256 position, bytes32 hash, uint64 weight))).
 */
export function entrantLeaf(position, hash, weight) {
  return keccak256(
    hexBytes(keccak256(concat([word(position), hexBytes(hash), word(weight)])))
  );
}

/**
 * The root of OpenZeppelin's StandardMerkleTree over the list, given as
 * [hash, weight] in list order: leaves sorted, stored from the end of a flat
 * array, each node the sorted-pair hash of its two children.
 */
export function entrantsRoot(list) {
  if (list.length === 0) throw new Error("an entrant list can't be empty");
  const leaves = list
    .map(([hash, weight], position) => entrantLeaf(position, hash, weight))
    .sort(compareHex);
  const tree = new Array(2 * leaves.length - 1);
  for (const [i, leaf] of leaves.entries()) tree[tree.length - 1 - i] = leaf;
  for (let i = tree.length - 1 - leaves.length; i >= 0; i--) {
    tree[i] = hashPair(tree[2 * i + 1], tree[2 * i + 2]);
  }
  return tree[0];
}

/**
 * The winners picked from the list, slot by slot, as
 * { entrantIndex, selectionValue, pick }. Sums over the entrants still in
 * are kept in a Fenwick tree, so each pick and removal takes log time.
 */
export function selectWinners(
  entropy,
  campaignId,
  drawingNumber,
  list,
  winnerCount,
  repeat = false
) {
  const weights = list.map(([, weight]) => weight);
  const sums = new Array(weights.length + 1).fill(0);
  const add = (index, delta) => {
    for (let i = index + 1; i < sums.length; i += i & -i) sums[i] += delta;
  };
  const find = target => {
    let at = 0;
    let rest = target;
    for (let step = 2 ** Math.floor(Math.log2(sums.length)); step >= 1; ) {
      const next = at + step;
      if (next < sums.length && sums[next] <= rest) {
        at = next;
        rest -= sums[next];
      }
      step = Math.floor(step / 2);
    }
    return at;
  };
  for (const [i, w] of weights.entries()) add(i, w);
  let remaining = weights.reduce((a, b) => a + b, 0);
  const entropyBytes = hexBytes(entropy);
  const id = campaignIdBytes32(campaignId);
  const picks = [];
  const slots = repeat ? winnerCount : Math.min(winnerCount, list.length);
  for (let slot = 0; slot < slots; slot++) {
    const threshold = (1n << 256n) % BigInt(remaining);
    let r;
    for (let k = 0n; ; k++) {
      r = keccak256(
        concat([
          entropyBytes,
          id,
          word(drawingNumber),
          ENTRANT_TAG,
          word(slot),
          word(k),
        ])
      );
      if (BigInt(r) >= threshold) break;
    }
    const pick = Number(BigInt(r) % BigInt(remaining));
    const entrantIndex = find(pick);
    picks.push({ entrantIndex, selectionValue: r, pick });
    if (repeat) continue;
    add(entrantIndex, -weights[entrantIndex]);
    remaining -= weights[entrantIndex];
  }
  return picks;
}

/**
 * The top prize is won at most once per draw. Of the winners whose roll
 * lands in the top tier (index 0, top prize first), the lowest random value
 * keeps it and the rest get the second tier, index 1. Takes each winner's
 * { randomValue, tier } and returns the final tier indexes.
 */
export function applyTopTierRule(rolled) {
  let keeper = -1;
  for (const [i, w] of rolled.entries()) {
    if (
      w.tier === 0 &&
      (keeper === -1 ||
        BigInt(w.randomValue) < BigInt(rolled[keeper].randomValue))
    ) {
      keeper = i;
    }
  }
  return rolled.map((w, i) => (w.tier === 0 && i !== keeper ? 1 : w.tier));
}

/* ---------- Checking a proof ---------- */

const enc = new TextEncoder();
const SELF_TEST = [
  ["", "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"],
  ["abc", "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"],
];

const usd = cents =>
  `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: cents % 100 ? 2 : 0,
  })}`;

/**
 * Why a proof value can't be checked, naming its field, or "" if it can.
 * `want` is "string" or "whole number".
 */
function fieldProblem(value, field, want) {
  if (want === "string" ? typeof value === "string" : Number.isInteger(value)) {
    return "";
  }
  if (value === undefined || value === null) return `${field} is missing`;
  const got = Array.isArray(value) ? "a list" : `a ${typeof value}`;
  return `${field} is ${got}, not a ${want}`;
}

const isObject = value => typeof value === "object" && value !== null;

/**
 * A proof value as text for a check's label or detail, whatever JSON it is.
 * Turning an arbitrary object into a string can throw, so this never does.
 * Control characters are escaped, so a proof can't move the cursor, hide
 * lines or print a fake result in the terminal.
 */
export const show = value => {
  if (typeof value === "string") {
    return [...value]
      .map(c => {
        const code = c.codePointAt(0);
        return code < 0x20 || (code >= 0x7f && code < 0xa0)
          ? `\\u${code.toString(16).padStart(4, "0")}`
          : c;
      })
      .join("");
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return "an unreadable value";
  }
};

/** A number for arithmetic, or NaN for anything else, so a sum never throws. */
const num = value => (typeof value === "number" ? value : Number.NaN);

/** The draw contract's limits. */
const MAX_TIERS = 16;
const MAX_WINNERS = 500;

/**
 * Every check on a proof, as { ok, label, detail? }. `ok` is true, false, or
 * null for something worth knowing that the math can't settle. `chain` is
 * what readChain found onchain. Without it the onchain record isn't checked,
 * and a note says so.
 */

export function verifyProof(proof, entrants, chain) {
  const checks = [];
  const check = (ok, label, detail) => checks.push({ ok, label, detail });

  for (const [input, want] of SELF_TEST) {
    if (keccak256(enc.encode(input)) !== want) {
      check(false, "keccak256 self-test", `hash of "${input}" is wrong`);
      return checks;
    }
  }

  if (!isObject(proof)) {
    check(false, "The proof is a JSON object");
    return checks;
  }
  const idProblem =
    fieldProblem(proof.campaign?.id, "campaign.id", "string") ||
    (/^[\x20-\x7e]{1,32}$/.test(proof.campaign.id)
      ? ""
      : "campaign.id isn't 1 to 32 ASCII characters");
  const keyProblems = [
    idProblem,
    fieldProblem(proof.drawing?.number, "drawing.number", "whole number"),
  ].filter(Boolean);
  if (keyProblems.length > 0) {
    check(
      false,
      "The proof names its campaign ID and drawing number",
      `${keyProblems.join(", ")}. This script reads ${show(proof.format ?? "an unknown format")} proofs only if they have both`
    );
    return checks;
  }

  const { denominator, tiers } = proof.prizeTable ?? {};
  if (!Array.isArray(tiers) || !tiers.every(isObject)) {
    check(
      false,
      "The proof has a prize table",
      "prizeTable.tiers is missing or isn't a list of tiers"
    );
    return checks;
  }
  if (!Array.isArray(proof.results) || !proof.results.every(isObject)) {
    check(
      false,
      "The proof has results",
      "results is missing or isn't a list of results"
    );
    return checks;
  }
  const total = tiers.reduce((n, t) => n + num(t.weight), 0);
  let running = 0;
  const tableOk =
    Number.isInteger(denominator) &&
    denominator > 0 &&
    tiers.length >= 2 &&
    tiers.length <= MAX_TIERS &&
    tiers.every(t => Number.isInteger(t.weight) && t.weight > 0) &&
    tiers.every(t => Number.isInteger(t.amountCents) && t.amountCents >= 0) &&
    total === denominator &&
    tiers.every(
      (t, i) => i === 0 || tiers[i - 1].amountCents >= t.amountCents
    ) &&
    tiers.every(t => {
      running += t.weight;
      return t.threshold === undefined || t.threshold === running;
    });
  check(
    tableOk,
    `Prize table: 2 to ${MAX_TIERS} tiers, weights adding up to ${total.toLocaleString("en-US")} of ${num(denominator).toLocaleString("en-US")} rolls, top prize first`
  );
  // Every prize below comes from the table, so there's nothing more to check.
  if (!tableOk) return checks;
  const withinLimit = proof.results.length <= MAX_WINNERS;
  check(
    withinLimit,
    `At most ${MAX_WINNERS} winners, the contract's limit (${proof.results.length})`
  );
  // The contract can't have drawn more, so don't spend time on the rest.
  if (!withinLimit) return checks;
  const resultAt = new Map(proof.results.map(r => [r.position, r]));

  const entrantList = proof.entrantList;
  if (!isObject(entrantList)) {
    check(
      false,
      "The proof has an entrant list",
      `not an entrants draw proof (${show(proof.format ?? "unknown format")}). This script checks prizerail-draw-proof/3 proofs`
    );
    return checks;
  }
  // Every pick and roll comes from the random value, but the list's root
  // doesn't, so a missing one still leaves the root to check.
  const entropy = proof.entropy?.value;
  const entropyProblem =
    fieldProblem(entropy, "entropy.value", "string") ||
    (HASH.test(entropy) ? "" : "entropy.value isn't 32 bytes of hex");
  if (entropyProblem) {
    check(
      false,
      "The proof has its random value",
      `${entropyProblem}, so no pick or roll was checked`
    );
  }
  const badPositions = proof.results
    .map((r, i) =>
      fieldProblem(r.position, `results[${i}].position`, "whole number")
    )
    .filter(Boolean);
  if (badPositions.length > 0) {
    check(false, "Every result has a position", badPositions.join(", "));
  }
  // The winners are the results in slot order, picked from the list.
  const winners = [...proof.results]
    .sort((a, b) => num(a.position) - num(b.position))
    .map(r => r.winner);
  checkEntrants(proof, entrants, check, resultAt, !entropyProblem);
  check(
    proof.results.length === winners.length,
    `One result per winner (${proof.results.length})`
  );
  if (!entropyProblem) checkRolls(proof, check, resultAt, winners);

  const { lockedAt } = entrantList;
  const { revealedAt, provider, requestId } = proof.entropy ?? {};
  // Both times are required: a proof without one could hide a list that
  // was locked after the random value was known. Only UTC times count, so
  // the result can't depend on the verifier's time zone, and a date that
  // doesn't exist, like 30 February, doesn't roll over into March.
  const isTime = value =>
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(Date.parse(value)).toISOString().slice(0, 19) ===
      value.slice(0, 19);
  check(
    isTime(lockedAt) &&
      isTime(revealedAt) &&
      Date.parse(lockedAt) < Date.parse(revealedAt),
    "The list was locked before the random value was revealed",
    !isTime(lockedAt)
      ? "entrantList.lockedAt is missing or isn't a time"
      : !isTime(revealedAt)
        ? "entropy.revealedAt is missing or isn't a time"
        : "by Prizerail's own timestamps"
  );
  if (provider === "mock") {
    check(
      null,
      "Random value source: test randomness",
      "made by Prizerail in a test environment, so it can't be checked independently"
    );
  } else {
    try {
      checkChain(proof, chain, check, provider, requestId);
    } catch (error) {
      // An endpoint's answer is as untrusted as the proof: one this script
      // can't read is a failed check, not a crash.
      check(
        false,
        "Onchain: the record is readable",
        show(error instanceof Error ? error.message : error)
      );
    }
  }
  return checks;
}

/** Each winner's random value, roll and prize. */
function checkRolls(proof, check, resultAt, winners) {
  const entropy = proof.entropy.value;
  const { denominator, tiers } = proof.prizeTable;
  // Every winner's roll first, since the top-tier rule looks across them.
  const rolled = winners.map((_, position) => {
    const randomValue = winnerRandomValue(
      entropy,
      proof.campaign.id,
      proof.drawing.number,
      position,
      denominator
    );
    const roll = rollFor(randomValue, denominator);
    return { randomValue, roll, tier: tierForRoll(tiers, roll) };
  });
  const finalTiers = applyTopTierRule(rolled);
  for (const [position, winner] of winners.entries()) {
    const result = resultAt.get(position);
    const label = `Winner ${position} (${show(winner)})`;
    if (!result || result.winner !== winner) {
      check(false, label, "no result for this position and winner");
      continue;
    }
    const { randomValue, roll } = rolled[position];
    const tier = finalTiers[position];
    const amountCents = tier === -1 ? null : tiers[tier].amountCents;
    const demoted = rolled[position].tier === 0 && tier === 1;
    const problems = [
      fieldProblem(winner, "winner", "string"),
      fieldProblem(result.randomValue, "randomValue", "string") ||
        (randomValue !== result.randomValue.toLowerCase() &&
          `random value should be ${randomValue}`),
      fieldProblem(result.roll, "roll", "whole number") ||
        (roll !== result.roll && `roll should be ${roll}`),
      fieldProblem(result.amountCents, "amountCents", "whole number") ||
        (amountCents !== result.amountCents &&
          `prize should be ${amountCents === null ? "none" : usd(amountCents)}`),
    ].filter(Boolean);
    const wins = Number.isInteger(result.amountCents)
      ? usd(result.amountCents)
      : "an unstated prize";
    check(
      problems.length === 0,
      `${label}: roll ${roll.toLocaleString("en-US")} wins ${wins}${demoted ? ", the second prize, since another winner with a lower random value kept the top one" : ""}`,
      problems.join(", ") || undefined
    );
  }
}

/**
 * The entrant list's checks: its root, then every pick, if the proof has a
 * usable random value (`picksCheckable`).
 */
function checkEntrants(proof, entrants, check, results, picksCheckable) {
  const { root, count, totalWeight, winnersRequested } = proof.entrantList;
  // Proofs from before the setting have no field, and those draws took
  // each winner out.
  const repeat = proof.entrantList.repeatWinners === true;
  const repeatValue = proof.entrantList.repeatWinners;
  const fieldProblems = [
    repeatValue === undefined || typeof repeatValue === "boolean"
      ? ""
      : "entrantList.repeatWinners isn't true or false",
    fieldProblem(root, "entrantList.root", "string") ||
      (HASH.test(root) ? "" : "entrantList.root isn't 32 bytes of hex"),
    fieldProblem(count, "entrantList.count", "whole number") ||
      (count < 1 ? "entrantList.count is below 1" : ""),
    fieldProblem(totalWeight, "entrantList.totalWeight", "whole number") ||
      (Number.isSafeInteger(totalWeight)
        ? ""
        : "entrantList.totalWeight is too big"),
    fieldProblem(
      winnersRequested,
      "entrantList.winnersRequested",
      "whole number"
    ) ||
      (winnersRequested < 1 || winnersRequested > MAX_WINNERS
        ? `entrantList.winnersRequested isn't from 1 to ${MAX_WINNERS}`
        : ""),
  ].filter(Boolean);
  if (fieldProblems.length > 0) {
    check(
      false,
      "The proof's entrant list fields are well formed",
      fieldProblems.join(", ")
    );
    return;
  }
  // Without repeat winners each entrant fills at most one slot, so the draw
  // has as many winners as asked for, or as entrants if fewer. With them,
  // every slot asked for is filled. Draws the first contracts ran never
  // repeat, so their proofs say false or leave the field out.
  const expected = repeat
    ? winnersRequested
    : Math.min(winnersRequested, count);
  check(
    proof.results.length === expected,
    `${expected} winner${expected === 1 ? "" : "s"}: ${winnersRequested} asked for, from ${count.toLocaleString("en-US")} entrants${repeat ? ", repeat winners allowed" : ""}`
  );
  if (!Array.isArray(entrants)) {
    // The root and the picks are what make an entrants draw checkable, so
    // a run that couldn't load the list hasn't verified the draw.
    check(
      false,
      "Entrant list loaded",
      "the root and the picks weren't checked. Pass the proof's link, or the list's link or file as a second argument"
    );
    return;
  }
  const bad = entrants.findIndex(
    e =>
      !Array.isArray(e) ||
      e.length !== 3 ||
      !Number.isInteger(e[0]) ||
      typeof e[1] !== "string" ||
      !HASH.test(e[1]) ||
      !Number.isInteger(e[2]) ||
      e[2] < 1 ||
      e[2] > MAX_WEIGHT
  );
  if (bad !== -1) {
    check(
      false,
      "Entrant list is well formed",
      `row ${bad} isn't [index, 32-byte hash, whole weight from 1 to 2^32 - 1]`
    );
    return;
  }
  // The root is a set commitment: the index in each row is the list's only
  // order, so rows are sorted by it, and the indices must be exactly
  // 0 to count - 1, with no duplicate, gap or stray.
  const sorted = [...entrants].sort((a, b) => a[0] - b[0]);
  const stray = sorted.findIndex((e, i) => e[0] !== i);
  if (stray !== -1) {
    check(
      false,
      `Entrant indices run exactly 0 to ${(entrants.length - 1).toLocaleString("en-US")}`,
      `found index ${sorted[stray][0]} where ${stray} belongs, so the list has a duplicate, a gap or a stray index`
    );
    return;
  }
  const list = sorted.map(([, hash, weight]) => [hash, weight]);
  const total = list.reduce((n, [, weight]) => n + weight, 0);
  const sized =
    entrants.length === count &&
    Number.isSafeInteger(total) &&
    total === totalWeight;
  check(
    sized,
    `Entrant list has ${count.toLocaleString("en-US")} entrants and ${totalWeight.toLocaleString("en-US")} total weight`,
    sized ? undefined : `got ${entrants.length} entrants and ${total} weight`
  );
  // The root and the picks are only defined for the committed list.
  if (!sized) return;
  const computed = entrantsRoot(list);
  check(
    computed === root.toLowerCase(),
    "Entrant list root matches the list",
    computed === root.toLowerCase() ? undefined : `computed ${computed}`
  );
  if (!picksCheckable) return;
  const picks = selectWinners(
    proof.entropy.value,
    proof.campaign.id,
    proof.drawing.number,
    list,
    expected,
    repeat
  );
  for (const [slot, pick] of picks.entries()) {
    const result = results.get(slot);
    const label = `Slot ${slot} pick`;
    if (!result) {
      check(false, label, "no result for this slot");
      continue;
    }
    const entry = list.at(pick.entrantIndex);
    const problems = [
      fieldProblem(result.selectionValue, "selectionValue", "string") ||
        (pick.selectionValue !== result.selectionValue.toLowerCase() &&
          `selection value should be ${pick.selectionValue}`),
      fieldProblem(result.pick, "pick", "whole number") ||
        (pick.pick !== result.pick && `pick should be ${pick.pick}`),
      fieldProblem(result.entrantPosition, "entrantPosition", "whole number") ||
        (pick.entrantIndex !== result.entrantPosition &&
          `winner should be entrant ${pick.entrantIndex}`),
      fieldProblem(result.winner, "winner", "string") ||
        (winnerHash(result.winner) !== entry[0].toLowerCase() &&
          `${result.winner} doesn't hash to entrant ${pick.entrantIndex}`),
    ].filter(Boolean);
    check(
      problems.length === 0,
      `${label}: lands on entrant ${pick.entrantIndex.toLocaleString("en-US")} (${show(result.winner)})`,
      problems.join(", ") || undefined
    );
  }
}

/* ---------- The onchain record ---------- */

/**
 * Where draws run. The contract and Pyth Entropy addresses are fixed here,
 * so a proof can't point at a contract of its own. Compare them with
 * https://docs.prizerail.com/verification/verify-a-draw. The endpoints are
 * public and need no key. They're tried in order until two answer.
 */
const CHAINS = {
  base: {
    name: "Base",
    chainId: 8453,
    contracts: [
      "0xa3ae747d1de8f26243ca979c1bd0e28779fbeb48",
      // Also records whether a draw allows repeat winners.
      "0xe7bd32a4cc6834b3a85718e582c65e60d1dbbd52",
    ],
    entropy: "0x6e7d74fa7d5c90fef9f0512987605a6d546181bb",
    rpcs: [
      "https://mainnet.base.org",
      "https://base-rpc.publicnode.com",
      "https://base.drpc.org",
      "https://base.gateway.tenderly.co",
    ],
  },
  "base-sepolia": {
    name: "Base Sepolia",
    chainId: 84532,
    // A test network: a draw on it is a test draw, and a note says so.
    test: true,
    contracts: [
      "0xa1f3efa58b292071a4e4cf677e366b4ad68f5434",
      "0x972ed36eb4205404999453652fe28332e10faf08",
    ],
    entropy: "0x41c9e39574f40ad34c79f1c99b66a45efb830d4c",
    rpcs: [
      "https://sepolia.base.org",
      "https://base-sepolia-rpc.publicnode.com",
      "https://base-sepolia.drpc.org",
    ],
  },
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const topic = signature => keccak256(enc.encode(signature));
const REQUESTED =
  "DrawingRequested(bytes32,uint64,uint64,(uint256[],uint32[]),(bytes32,uint64,uint64),uint32";
/** The first contract's event, then the one that also records repeat winners. */
const REQUESTED_TOPICS = [topic(`${REQUESTED})`), topic(`${REQUESTED},bool)`)];
const FULFILLED_TOPIC = topic(
  "DrawingFulfilled(bytes32,uint64,uint64,bytes32,bytes32,uint8[],uint256[])"
);
/** The contract's amounts are USDC base units: a cent is 10,000 of them. */
const UNITS_PER_CENT = 10_000n;

const toHex = bytes =>
  `0x${[...bytes].map(b => b.toString(16).padStart(2, "0")).join("")}`;

/** What the proof says about its onchain record, or the reason it can't be read. */
function chainInputs(proof) {
  const c = proof.entropy?.chain;
  if (!isObject(c)) return { missing: true };
  const chain =
    typeof c.network === "string" && Object.hasOwn(CHAINS, c.network)
      ? CHAINS[c.network]
      : null;
  const problems = [
    chain
      ? ""
      : `entropy.chain.network is ${show(c.network)}, not ${Object.keys(CHAINS).join(" or ")}`,
    typeof c.contract === "string" && ADDRESS.test(c.contract)
      ? ""
      : "entropy.chain.contract isn't an address",
    typeof c.requestTx === "string" && HASH.test(c.requestTx)
      ? ""
      : "entropy.chain.requestTx isn't a transaction hash",
    typeof c.fulfilTx === "string" && HASH.test(c.fulfilTx)
      ? ""
      : "entropy.chain.fulfilTx isn't a transaction hash",
    typeof c.sequenceNumber === "string" && /^\d{1,20}$/.test(c.sequenceNumber)
      ? ""
      : "entropy.chain.sequenceNumber isn't a whole number",
  ].filter(Boolean);
  if (problems.length > 0) return { problem: problems.join(", ") };
  return {
    chain,
    contract: c.contract.toLowerCase(),
    requestTx: c.requestTx.toLowerCase(),
    fulfilTx: c.fulfilTx.toLowerCase(),
    sequence: BigInt(c.sequenceNumber),
  };
}

/**
 * A draw's onchain record, for verifyProof: the proof's request and reveal
 * transactions as up to two endpoints report them. Only the endpoints fixed
 * in this file are asked, or `rpc` if you pass your own, never a link from
 * the proof. Returns undefined when the proof has nothing to look up, and
 * never throws: an endpoint that fails is listed in `errors`, and one that
 * answers but has no such transaction in `absent`, which fails the draw
 * unless two others report it.
 * `options` can carry the `fetch` to use and a per-request `timeoutMs`. An
 * endpoint that has no such transaction is asked once more after `retryMs`
 * (3 seconds by default), since one can be a moment behind a draw that only
 * just ran.
 */
export async function readChain(proof, options) {
  const {
    fetch = globalThis.fetch,
    timeoutMs = 10_000,
    retryMs = 3000,
    rpc,
  } = isObject(options) ? options : {};
  if (!isObject(proof) || proof.entropy?.provider === "mock") return undefined;
  const inputs = chainInputs(proof);
  // Nothing an unlisted contract logged counts, so there's nothing to read.
  if (!inputs.chain?.contracts.includes(inputs.contract)) return undefined;
  const call = async (url, method, params) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    if (!isObject(body) || body.error || body.result === undefined) {
      throw new Error(show(body?.error?.message ?? "no result"));
    }
    return body.result;
  };
  const lower = value => {
    if (typeof value !== "string") throw new Error("a malformed answer");
    return value.toLowerCase();
  };
  // A JSON-RPC quantity as a number, or a hash as it should be.
  const quantity = value => {
    const hex = lower(value);
    const n = /^0x[0-9a-f]{1,13}$/.test(hex) ? Number(BigInt(hex)) : -1;
    if (!Number.isSafeInteger(n) || n < 0)
      throw new Error("a malformed answer");
    return n;
  };
  const hash = value => {
    const hex = lower(value);
    if (!HASH.test(hex)) throw new Error("a malformed answer");
    return hex;
  };
  // One transaction as an endpoint reports it, or null if it has none.
  const read = async (url, tx) => {
    const receipt = await call(url, "eth_getTransactionReceipt", [tx]);
    if (receipt === null) return null;
    if (!isObject(receipt) || !Array.isArray(receipt.logs)) {
      throw new Error("a malformed answer");
    }
    if (hash(receipt.transactionHash) !== tx) {
      throw new Error("a different transaction from the one asked for");
    }
    // The block's time only goes in a label. An endpoint that has dropped
    // old blocks still has the receipt, so it reads without one.
    let time = null;
    try {
      const block = await call(url, "eth_getBlockByNumber", [
        lower(receipt.blockNumber),
        false,
      ]);
      const seconds = quantity(block.timestamp);
      // Only from the transaction's own block, and seconds a date can hold.
      if (hash(block.hash) === hash(receipt.blockHash) && seconds <= 8.64e12) {
        time = seconds;
      }
    } catch {}
    return {
      succeeded: lower(receipt.status) === "0x1",
      block: quantity(receipt.blockNumber),
      blockHash: hash(receipt.blockHash),
      time,
      logs: receipt.logs.map(log => ({
        address: lower(log.address),
        topics: log.topics.map(lower),
        data: lower(log.data),
      })),
    };
  };
  const both = url =>
    Promise.all([read(url, inputs.requestTx), read(url, inputs.fulfilTx)]);
  // null is no endpoint. Anything else, an empty string included, is yours.
  const own = rpc !== undefined && rpc !== null;
  const reads = [];
  const absent = [];
  const errors = [];
  for (const url of own ? [rpc] : inputs.chain.rpcs) {
    if (reads.length === 2) break;
    let host = "your endpoint";
    try {
      host = new URL(url).host;
      if (!/^https?:\/\//.test(url)) throw new Error("not an http link");
      const id = quantity(await call(url, "eth_chainId", []));
      if (id !== inputs.chain.chainId) {
        throw new Error(`serves chain ${id}, not ${inputs.chain.name}`);
      }
      let [request, reveal] = await both(url);
      if (request === null || reveal === null) {
        await new Promise(resolve => setTimeout(resolve, retryMs));
        [request, reveal] = await both(url);
      }
      if (request === null || reveal === null) {
        absent.push(
          `${host} has no ${request === null ? "request" : "reveal"} transaction with the proof's hash`
        );
        continue;
      }
      reads.push({ source: host, request, reveal });
    } catch (error) {
      errors.push(
        `${host}: ${show(error instanceof Error ? error.message : error)}`
      );
    }
  }
  return { reads, absent, errors, own };
}

/** An event's data as 32-byte words. */
function eventWords(data) {
  if (typeof data !== "string" || !/^0x([0-9a-f]{64})*$/.test(data)) {
    throw new Error("an event's data isn't whole 32-byte words");
  }
  const words = [];
  for (let i = 2; i < data.length; i += 64) {
    words.push(BigInt(`0x${data.slice(i, i + 64)}`));
  }
  return words;
}

const wordAt = (words, i) => {
  if (!Number.isInteger(i) || i < 0 || i >= words.length) {
    throw new Error("an event's data is shorter than its own layout");
  }
  return words[i];
};

/** How many words a byte offset stored at word `i` is, counted from `base`. */
const offsetAt = (words, base, i) => {
  const offset = wordAt(words, i);
  if (offset % 32n !== 0n || offset > BigInt(words.length * 32)) {
    throw new Error("an event's data has a bad offset");
  }
  return base + Number(offset / 32n);
};

/** The array whose offset, counted from word `base`, is stored at word `i`. */
function arrayAt(words, base, i) {
  const start = offsetAt(words, base, i);
  const length = wordAt(words, start);
  if (length > BigInt(words.length)) {
    throw new Error("an event's data has an array longer than itself");
  }
  return Array.from({ length: Number(length) }, (_, n) =>
    wordAt(words, start + 1 + n)
  );
}

/** ", at <time>" for a label, or nothing when no endpoint gave the block's time. */
const when = seconds =>
  Number.isFinite(seconds)
    ? `, at ${new Date(seconds * 1000).toISOString()}`
    : "";

/**
 * The onchain checks, from what readChain found. Every label starts with
 * "Onchain" or "Random value source", so a page can group them.
 */
function checkChain(proof, record, check, provider, requestId) {
  const source = `Random value source: ${show(provider)}${requestId ? ` request ${show(requestId)}` : ""}`;
  const inputs = chainInputs(proof);
  // Draws get their random value from Pyth, or from test randomness, which
  // verifyProof notes before it gets here. Any other source is one this
  // script can't check, and a Pyth draw always has its two transactions.
  if (provider !== "pyth") {
    check(
      false,
      source,
      "this script only knows pyth and mock, so the random value can't be checked"
    );
    return;
  }
  if (inputs.missing) {
    check(
      false,
      "Onchain: the proof names its transactions",
      "the proof says its random value came from Pyth, but names no chain transactions"
    );
    return;
  }
  if (inputs.problem) {
    check(false, "Onchain: the proof names its transactions", inputs.problem);
    return;
  }
  const { chain, contract, sequence } = inputs;
  // Before anything is read: a contract this script doesn't list fails with
  // or without a network, and nothing it logged counts.
  const known = chain.contracts.includes(contract);
  check(
    known,
    `Onchain: the draw ran on Prizerail's ${chain.name} contract, ${contract}`,
    known ? undefined : "this script doesn't list that contract"
  );
  if (!known) return;
  if (chain.test) {
    check(
      null,
      `Onchain: ${chain.name} is a test network`,
      "so this is a test draw, not a real campaign's"
    );
  }
  if (!isObject(record) || !Array.isArray(record.reads)) {
    check(
      null,
      source,
      `the onchain record wasn't looked up. Run this script with a network connection, or check the transactions on ${chain.name}'s explorer`
    );
    return;
  }
  const list = value => (Array.isArray(value) ? value.map(show) : []);
  const errors = list(record.errors);
  const absent = list(record.absent);
  const own = record.own === true;
  // An endpoint that answered and has no such transaction is evidence
  // against the proof, unless two others report it: public endpoints drop
  // old history, so an old draw is missing from some of them.
  if (absent.length > 0 && record.reads.length < 2) {
    const have = record.reads.map(r => show(r.source)).join(" and ");
    check(
      false,
      `Onchain: the proof's transactions are on ${chain.name}`,
      `${absent.join(". ")}${have ? `, and only ${have} reported them` : ""}. Public endpoints drop old history, so for an old draw pass --rpc with an endpoint that keeps it`
    );
    return;
  }
  if (record.reads.length === 0) {
    // Nothing was read. An endpoint you asked for by name has to answer.
    check(
      own ? false : null,
      own ? "Onchain: your endpoint answered" : source,
      own
        ? errors.join(". ") || "it reported nothing"
        : `no ${chain.name} endpoint answered, so the onchain record wasn't checked (${errors.join(". ") || "none tried"}). Pass --rpc with an endpoint of your own`
    );
    return;
  }
  const [first, second] = record.reads;
  // Everything but the block's time, which an endpoint can be without.
  const facts = r =>
    JSON.stringify(
      [r.request, r.reveal].map(tx => [
        tx.succeeded,
        tx.block,
        tx.blockHash,
        tx.logs,
      ])
    );
  const same = (a, b) => facts(a) === facts(b);
  if (second && !same(first, second)) {
    check(
      false,
      `Onchain: ${show(first.source)} and ${show(second.source)} agree on the record`,
      "the two endpoints report different transactions, so neither was used"
    );
    return;
  }
  // One public endpoint with nothing to compare it with is a note. Your own
  // endpoint is the one you chose to trust.
  check(
    second || own ? true : null,
    second
      ? `Onchain: record read from ${show(first.source)} and ${show(second.source)}, which agree`
      : `Onchain: record read from ${show(first.source)}`,
    second
      ? undefined
      : own
        ? "the endpoint you passed"
        : "no second endpoint answered to compare it with, so the checks below rest on this one"
  );
  if (absent.length > 0) {
    check(
      null,
      "Onchain: another endpoint has dropped this draw's history",
      `${absent.join(". ")}. The two above have it`
    );
  }

  const { request, reveal } = first;
  const { entrantList, prizeTable } = proof;
  const indexed = [
    toHex(campaignIdBytes32(proof.campaign.id)),
    toHex(word(proof.drawing.number)),
    toHex(word(sequence)),
  ];
  const find = (tx, topics) =>
    tx.logs.find(
      log =>
        log.address === contract &&
        topics.includes(log.topics[0]) &&
        indexed.every((value, i) => log.topics[i + 1] === value)
    );
  // Pyth's own contract logs each request and each reveal, naming who asked
  // and the request's number.
  const padded = `0x${"0".repeat(24)}${contract.slice(2)}`;
  const pyth = tx =>
    tx.logs.some(
      log =>
        log.address === chain.entropy &&
        log.topics.includes(padded) &&
        log.topics.includes(indexed[2])
    );
  const equal = (got, want, name) =>
    Number.isInteger(want) && got === BigInt(want)
      ? ""
      : `${name} is ${got} onchain`;

  const requested = find(request, REQUESTED_TOPICS);
  const lockLabel = `Onchain: the contract recorded the list's root in block ${request.block.toLocaleString("en-US")}${when(first.request.time ?? second?.request.time)}`;
  if (!request.succeeded || !requested) {
    check(
      false,
      lockLabel,
      request.succeeded
        ? "the request transaction has no DrawingRequested event from the contract for this campaign, draw number and request"
        : "the request transaction failed"
    );
    return;
  }
  const asked = eventWords(requested.data);
  const repeats = requested.topics[0] === REQUESTED_TOPICS[1];
  const repeat = entrantList?.repeatWinners === true;
  const root = `0x${wordAt(asked, 1).toString(16).padStart(64, "0")}`;
  const lockProblems = [
    root === String(entrantList?.root).toLowerCase()
      ? ""
      : `the root onchain is ${root}`,
    equal(wordAt(asked, 2), entrantList?.count, "the entrant count"),
    equal(wordAt(asked, 3), entrantList?.totalWeight, "the total weight"),
    // The contract is asked for the slots a draw fills: every one asked
    // for with repeat winners, and no more than there are entrants without.
    equal(
      wordAt(asked, 4),
      repeat
        ? entrantList?.winnersRequested
        : Math.min(entrantList?.winnersRequested, entrantList?.count),
      "the number of winners"
    ),
    (repeats ? wordAt(asked, 5) === 1n : false) === repeat
      ? ""
      : `repeat winners are ${repeat ? "off" : "on"} onchain`,
    pyth(request) ? "" : "Pyth Entropy logged no request from the contract",
  ].filter(Boolean);
  check(
    lockProblems.length === 0,
    lockLabel,
    lockProblems.join(", ") || undefined
  );

  const table = offsetAt(asked, 0, 0);
  const amounts = arrayAt(asked, table, table);
  const thresholds = arrayAt(asked, table, table + 1);
  let running = 0n;
  const tableOk =
    amounts.length === prizeTable.tiers.length &&
    thresholds.length === prizeTable.tiers.length &&
    prizeTable.tiers.every((tier, i) => {
      running += BigInt(tier.weight);
      return (
        amounts[i] === BigInt(tier.amountCents) * UNITS_PER_CENT &&
        thresholds[i] === running
      );
    });
  check(
    tableOk,
    "Onchain: the prize table was recorded with it",
    tableOk ? undefined : "the tiers onchain aren't the proof's"
  );

  const fulfilled = find(reveal, [FULFILLED_TOPIC]);
  const revealLabel = `Onchain: Pyth Entropy delivered the random value in block ${reveal.block.toLocaleString("en-US")}${when(first.reveal.time ?? second?.reveal.time)}`;
  if (!reveal.succeeded || !fulfilled) {
    check(
      false,
      revealLabel,
      reveal.succeeded
        ? "the reveal transaction has no DrawingFulfilled event from the contract for this campaign, draw number and request"
        : "the reveal transaction failed"
    );
    return;
  }
  const answered = eventWords(fulfilled.data);
  const hex = i => `0x${wordAt(answered, i).toString(16).padStart(64, "0")}`;
  const revealProblems = [
    hex(0) === String(proof.entropy?.value).toLowerCase()
      ? ""
      : `the random value onchain is ${hex(0)}`,
    hex(1) === root ? "" : "the reveal names a different list root",
    pyth(reveal) ? "" : "Pyth Entropy logged no reveal to the contract",
  ].filter(Boolean);
  check(
    revealProblems.length === 0,
    revealLabel,
    revealProblems.join(", ") || undefined
  );
  const gap = reveal.block - request.block;
  check(
    gap > 0,
    "Onchain: the list's root was recorded before the random value existed",
    gap > 0
      ? `${gap.toLocaleString("en-US")} block${gap === 1 ? "" : "s"} earlier`
      : "the random value wasn't delivered in a later block"
  );

  const paid = arrayAt(answered, 0, 3);
  // Slot by slot, so a result listed twice can't stand in for another.
  const byPosition = new Map(proof.results.map(r => [r.position, r]));
  const prizesOk =
    paid.length === proof.results.length &&
    paid.every((amount, position) => {
      const r = byPosition.get(position);
      return (
        r !== undefined &&
        Number.isInteger(r.amountCents) &&
        amount === BigInt(r.amountCents) * UNITS_PER_CENT
      );
    });
  check(
    prizesOk,
    `Onchain: the contract worked out the same ${paid.length === 1 ? "prize" : `${paid.length.toLocaleString("en-US")} prizes`}`,
    prizesOk ? undefined : "the prizes onchain aren't the proof's"
  );
}

/**
 * One line on how a run went, with the counts: "All 16 checks passed.", or
 * "2 of 16 checks failed.". Notes, the i lines, are counted apart, since
 * they're neither a pass nor a failure.
 */
export function summary(checks) {
  const list = Array.isArray(checks) ? checks : [];
  const passed = list.filter(c => c?.ok === true).length;
  const failed = list.filter(c => c?.ok === false).length;
  const notes = list.filter(c => c?.ok === null).length;
  const read = notes
    ? ` Read the ${notes === 1 ? "note" : `${notes} notes`} (i) for what this run couldn't settle.`
    : "";
  if (failed) {
    const total = passed + failed;
    return `${failed} of ${total} check${total === 1 ? "" : "s"} failed.${read}`;
  }
  if (passed === 0) return `No checks ran.${read}`;
  return `${passed === 1 ? "1 check" : `All ${passed} checks`} passed. Every result follows from the inputs.${read}`;
}

/**
 * Reads JSON from a link or a file. Links use `fetch` (the global one by
 * default) and give up after `timeoutMs`.
 */
async function readJson(
  source,
  { fetch = globalThis.fetch, timeoutMs = 30_000 } = {}
) {
  if (/^https?:\/\//.test(source)) {
    const response = await fetch(source, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`${source}: HTTP ${response.status}`);
    return response.json();
  }
  const { readFile } = await import("node:fs/promises");
  return JSON.parse(await readFile(source, "utf8"));
}

/**
 * Every page of an entrant list, as [index, hash, weight] rows in the order
 * served (checkEntrants sorts them by index). Pages are followed in order,
 * on the site the first one came from, exactly up to the page count the
 * first page states. A prizerail-entrants/1 page, from before rows carried
 * their index, has [hash, weight] rows indexed by place. `options` can
 * carry the `fetch` to use and a per-page `timeoutMs`.
 */
export async function readEntrants(source, options = {}) {
  const remote = /^https?:\/\//.test(source);
  const origin = remote ? new URL(source).origin : null;
  const list = [];
  let next = source;
  let pages = null;
  for (let expected = 1; ; expected++) {
    const page = await readJson(next, options);
    if (!isObject(page)) {
      throw new Error(`${next} isn't page ${expected} of the entrant list`);
    }
    pages ??= page.pages;
    if (
      page.page !== expected ||
      page.pages !== pages ||
      !Number.isInteger(pages) ||
      pages < 1 ||
      pages > MAX_PAGES ||
      !Array.isArray(page.entrants) ||
      !ENTRANTS_FORMATS.includes(page.format)
    ) {
      throw new Error(`${next} isn't page ${expected} of the entrant list`);
    }
    if (page.format === "prizerail-entrants/1") {
      if (!Number.isInteger(page.from)) {
        throw new Error(`${next} is a /1 page with no "from"`);
      }
      const bad = page.entrants.findIndex(row => !Array.isArray(row));
      if (bad !== -1) {
        throw new Error(`${next} row ${bad} isn't a list`);
      }
      list.push(...page.entrants.map((row, i) => [page.from + i, ...row]));
    } else {
      list.push(...page.entrants);
    }
    if (!page.next) {
      if (expected < pages) {
        throw new Error(
          `${next} is page ${expected} of ${pages} but links no further`
        );
      }
      return list;
    }
    if (!remote) {
      throw new Error(
        `${next} is one page of ${pages}. Pass the list's link instead, so every page is fetched.`
      );
    }
    if (expected >= pages) {
      throw new Error(`${next} links past the list's last page, ${pages}`);
    }
    const url = new URL(page.next, next);
    if (url.origin !== origin) {
      throw new Error(`${url.href} is on another site, so it wasn't fetched`);
    }
    next = url.href;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flag = args.indexOf("--rpc");
  const rpc = flag === -1 ? undefined : args.splice(flag, 2)[1];
  const [source, list] = args;
  if (!source || (flag !== -1 && !/^https?:\/\//.test(rpc ?? ""))) {
    console.log(
      "Usage: node verify-draw.mjs <proof.json file or link> [entrants.json file or link] [--rpc <your Base endpoint>]"
    );
    process.exit(2);
  }
  const proof = await readJson(source);
  let entrants;
  if (proof?.entrantList) {
    const listUrl = proof.entrantList.url;
    const listSource =
      list ??
      (/^https?:\/\//.test(source) && typeof listUrl === "string"
        ? new URL(listUrl, source).href
        : undefined);
    if (listSource) entrants = await readEntrants(listSource);
  }
  console.log(
    `\n${show(proof?.campaign?.name ?? "Unnamed campaign")}, draw of ${show(proof?.drawing?.drawAt ?? "an unknown time")} (${show(proof?.drawing?.id ?? "no draw ID")})\n`
  );
  const checks = verifyProof(proof, entrants, await readChain(proof, { rpc }));
  for (const { ok, label, detail } of checks) {
    const mark = ok === true ? "✓" : ok === false ? "✗" : "i";
    console.log(`${mark} ${label}${detail ? `\n    ${detail}` : ""}`);
  }
  console.log(`\n${summary(checks)}`);
  process.exit(checks.some(c => c.ok === false) ? 1 : 0);
}

// Run main() only when called as a script, not when imported.
if (typeof process !== "undefined" && process.argv?.[1]) {
  const { pathToFileURL } = await import("node:url");
  if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
      console.error(error.message);
      process.exit(2);
    });
  }
}
