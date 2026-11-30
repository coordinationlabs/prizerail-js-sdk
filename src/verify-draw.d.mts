/**
 * Types for verify-draw.mjs, the public verify script, which this package
 * ships unchanged. prizerail.com serves the same file at /verify/verify-draw.mjs,
 * and its tests check that copy matches the one in the published package.
 */
export type Check = { ok: boolean | null; label: string; detail?: string };
/** [index, keccak256(entrantId), weight] */
export type EntrantRow = [number, string, number];
/** A proof value as printable text. Never throws, and escapes control characters. */
export function show(value: unknown): string;
export function keccak256(bytes: Uint8Array): string;
export function winnerHash(winner: string): string;
export function entrantsRoot(list: [string, number][]): string;
/** One transaction as an endpoint reported it. */
export type ChainTransaction = {
  succeeded: boolean;
  block: number;
  blockHash: string;
  /** The block's time, in seconds. Null when the endpoint has dropped the block. */
  time: number | null;
  logs: { address: string; topics: string[]; data: string }[];
};
/**
 * A draw's onchain record: its request and reveal transactions from up to
 * two endpoints.
 */
export type ChainRecord = {
  reads: {
    source: string;
    request: ChainTransaction;
    reveal: ChainTransaction;
  }[];
  /** Endpoints that answered and have no such transaction. One fails the draw unless two others report it. */
  absent: string[];
  /** Endpoints that couldn't be read, as "host: reason". */
  errors: string[];
  /** True when the one endpoint asked was the caller's `rpc`. */
  own: boolean;
};
/**
 * Checks a proof. Pass readChain's result as `chain` to check the onchain
 * record as well. Without it, a note says it wasn't looked up.
 */
/**
 * One line on how a run went, with the counts: "All 16 checks passed.", or
 * "2 of 16 checks failed.". Notes are counted apart.
 */
export function summary(checks: Check[]): string;
export function verifyProof(
  proof: unknown,
  entrants?: EntrantRow[],
  chain?: ChainRecord
): Check[];
/**
 * Reads the proof's two transactions from public Base endpoints fixed in the
 * script, or from `rpc` alone when it's passed, an empty string included
 * (null is the same as leaving it out).
 * Undefined when the proof has nothing to look up, or names a contract the
 * script doesn't list. Never throws.
 */
export function readChain(
  proof: unknown,
  options?: {
    fetch?: typeof fetch;
    timeoutMs?: number;
    rpc?: string | null;
    /** How long to wait before asking an endpoint with no such transaction once more. Defaults to 3 seconds. */
    retryMs?: number;
  }
): Promise<ChainRecord | undefined>;
export function readEntrants(
  source: string,
  options?: { fetch?: typeof fetch; timeoutMs?: number }
): Promise<EntrantRow[]>;
