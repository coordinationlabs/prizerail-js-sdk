/** Shapes the Prizerail partner API returns, as documented at docs.prizerail.com. */

export type CampaignStatus = "draft" | "active" | "paused" | "ended";
export type Cadence = "hourly" | "daily" | "weekly" | "monthly";
export type DrawingStatus =
  | "open"
  | "locked"
  | "entropy_requested"
  | "settled"
  | "paid"
  /** No entries by the cutoff, so closed without a draw. */
  | "skipped";
export type DrawingKind =
  | "regular"
  | "guarantee"
  /** One forfeited prize drawn again, after its winner missed the publicity deadline. */
  | "redraw";
export type PayoutKind =
  | "lump_sum"
  | "large_prize"
  | "guarantee"
  /** One prize held until the winner's publicity is approved. */
  | "publicity_prize"
  /** A transfer straight to a verified winner, on a direct drawing. It can cover several of their prizes. */
  | "direct";
export type PayoutStatus =
  | "pending"
  | "submitted"
  | "confirmed"
  | "failed"
  | "held_manual"
  /** Waiting for the winner's publicity to be approved. */
  | "held_publicity"
  /** Never sent: the winner missed the publicity deadline. The prize is drawn again. */
  | "forfeited";
export type GuaranteeStatus = "not_needed" | "drawn" | "skipped";

export type PrizeTier = {
  amountCents: number;
  /** A tier wins on `weight` of the table's `denominator` rolls. */
  weight: number;
  /** One winner's chance of this prize, from 0 to 1. */
  odds: number;
};

export type PrizeTable = {
  id: string;
  version: number;
  denominator: number;
  /** Top prize first. */
  tiers: PrizeTier[];
  averagePrizeCents: number;
};

export type Campaign = {
  slug: string;
  name: string;
  status: CampaignStatus;
  /**
   * The public campaign page. `campaign.get()` fills it from `page` for
   * servers from before it shipped, so what it returns always has it.
   * Optional here so a `Campaign` built by hand, like a test fixture, needn't
   * change.
   */
  url?: string;
  /** @deprecated The same link as `url`, under its first name. Read `url`. */
  page: string;
  schedule: {
    cadence: Cadence;
    drawHour: number | null;
    drawMinute: number | null;
    drawWeekday: number | null;
    drawDayOfMonth: number | null;
    timezone: string;
    cutoffMinutes: number;
    startsAt: string | null;
    endsAt: string | null;
  };
  winnersPerDraw: number;
  /**
   * True when one entrant can win several slots in a draw. New drawings take
   * a change, so `nextDrawing.repeatWinners` can differ for up to one draw
   * period. Absent from servers before repeat winners shipped.
   */
  repeatWinners?: boolean;
  prizeTable: PrizeTable | null;
  guarantee: {
    amountCents: number;
    thresholdCents: number;
    periodDays: number;
  } | null;
  largePrizeThresholdCents: number | null;
  termsUrl: string;
  privacyUrl: string;
  nextDrawing: {
    id: string;
    drawAt: string;
    cutoffAt: string;
    winnersPerDraw: number;
    repeatWinners?: boolean;
    averagePrizeCents: number | null;
  } | null;
};

export type DrawingRef = { id: string; drawAt: string; cutoffAt: string };

/** Where a winner's publicity stands. */
export type PublicityStatus =
  | "awaiting"
  | "in_review"
  | "approved"
  | "rejected"
  /** The deadline passed with nothing sent, or with the last try rejected. */
  | "forfeited";

/**
 * Whether a winner must share their win before their prize is paid, where
 * that stands, and the link to send them. A winner whose prizes in one draw
 * add up to $1,000 or more is asked. Use `required`, not the amount.
 */
export type WinnerPublicity = {
  required: boolean;
  /** Null when it isn't required. */
  status: PublicityStatus | null;
  /**
   * The winner's own publicity form, to show only to them, until it's
   * approved, forfeited or their prize is closed. Then null.
   */
  url: string | null;
  /**
   * When the winner's time to share runs out, as an ISO time, while `status`
   * is `awaiting` or `rejected`. Past it, the prize is forfeited and drawn
   * again. Null otherwise. Absent from servers before it shipped.
   */
  deadline?: string | null;
};

export type Winner = {
  position: number;
  winner: string;
  displayName: string | null;
  avatarUrl: string | null;
  /** The wallet address the partner sent for them, to show. Never verified. */
  walletAddress: string | null;
  /** The rest is set once the drawing settles. */
  randomValue?: string;
  roll?: number;
  amountCents?: number;
  heldForManualPayout?: boolean;
  /** Set once the drawing settles. Absent from servers before it shipped. */
  publicity?: WinnerPublicity;
  /**
   * When the winner lost the prize for missing the publicity deadline, as an
   * ISO time, or null. Never pay a winner whose `forfeitedAt` is set, even
   * though `amountCents` still shows what they won. Absent from servers
   * before it shipped.
   */
  forfeitedAt?: string | null;
  /**
   * The `id` of the redraw that draws a forfeited prize again. Null when the
   * prize wasn't forfeited, and when nobody was left to draw.
   */
  replacedBy?: string | null;
};

export type Payout = {
  id: string;
  kind: PayoutKind;
  amountCents: number;
  status: PayoutStatus;
  chain: string;
  token: string;
  to: string;
  txHash: string | null;
  confirmedAt: string | null;
  /**
   * The winner a large-prize, publicity-prize or guarantee payout is for. Null
   * for the lump sum and for a direct payout.
   */
  winnerPosition: number | null;
};

export type Drawing = {
  id: string;
  kind: DrawingKind;
  /**
   * On a redraw, the prize it draws again: the drawing that held it, which
   * can itself be a redraw, and the forfeited winner's slot there. Null on
   * every other kind. Absent from servers before it shipped.
   */
  redrawOf?: { drawingId: string; winnerPosition: number } | null;
  /**
   * The drawing's place among the campaign's drawings of its kind. A
   * redraw's is its place among all the campaign's redraws, so match a
   * redraw to its drawing with `redrawOf`, not by number.
   */
  number: number | null;
  drawAt: string;
  cutoffAt: string;
  status: DrawingStatus;
  /**
   * The drawing's public page, by its date link, like
   * `https://www.prizerail.com/campaigns/your-app/draws/2026-11-22`. Null
   * until the drawing is settled, and always for a skipped drawing or a draft
   * campaign. Optional for servers from before November 19, 2026.
   */
  url?: string | null;
  /**
   * The drawing's step-by-step check, like `.../draws/2026-11-22/verify`.
   * Null whenever `url` is. Optional, since servers from before it shipped
   * (see the API changelog) don't send it.
   */
  verifyUrl?: string | null;
  /** The drawing's proof.json. Null whenever `url` is. */
  proofUrl?: string | null;
  winnersExpected: number;
  /** Whether one entrant can win several slots in this drawing. */
  repeatWinners?: boolean;
  /**
   * Who pays the winners. `partner_wallet`: Prizerail sends the prizes to your
   * payout wallet and you pay each winner. `direct_winner`: Prizerail pays
   * each winner itself.
   */
  payoutMode?: "partner_wallet" | "direct_winner";
  prizeTable: PrizeTable | null;
  needsAttention: string | null;
  winners: Winner[];
  payouts: Payout[];
  verification: {
    winnersCommitment: string | null;
    lockedAt: string | null;
    entropyProvider: string | null;
    entropyRequestId: string | null;
    entropy: string | null;
    entropyRevealedAt: string | null;
    chain: Record<string, unknown> | null;
    prizeTableId: string | null;
  };
};

/** One entrant in one drawing, from `drawings.entrant()`. */
export type EntrantLookup = {
  drawing: {
    id: string;
    kind: DrawingKind;
    number: number | null;
    drawAt: string;
    cutoffAt: string;
    status: DrawingStatus;
  };
  entrantId: string;
  /** Whether the drawing holds entries for this id. */
  entered: boolean;
  /**
   * Their number of entries, or null if they didn't enter. In a guarantee
   * draw, their total from every draw in the period.
   */
  entries: number | null;
  /**
   * Their place in the locked entrant list. Null until the drawing locks,
   * shortly after the cutoff. Set from the start in a guarantee draw.
   */
  position: number | null;
  /**
   * When their first entry for this drawing arrived. In a guarantee draw,
   * when the draw was made.
   */
  receivedAt: string | null;
  /**
   * Whether the winners are known: true once settled or paid. Until then
   * `winner` is null for everyone, so null alone doesn't mean they lost.
   */
  drawn: boolean;
  /**
   * Their win, or null. `position` is their slot in the drawing's winners.
   * With repeat winners it's their first slot, so credit users from
   * `winners` or `totalCents`.
   */
  winner: EntrantSlot | null;
  /** Every slot they won, in slot order. Empty until drawn. */
  winners?: EntrantSlot[];
  /** What they won in all, or null if they didn't win. */
  totalCents?: number | null;
  /**
   * Whether they must share their win before it's paid, and the link to send
   * them. Null if they didn't win. Absent from servers before it shipped.
   */
  publicity?: WinnerPublicity | null;
};

/** One winning slot in `drawings.entrant()`. */
export type EntrantSlot = {
  position: number;
  amountCents: number;
  heldForManualPayout: boolean;
  /**
   * The person's publicity, on a direct drawing only. The top-level
   * `EntrantLookup.publicity` is there on every drawing.
   */
  publicity?: WinnerPublicity;
};

export type DrawingsPage = {
  drawings: Drawing[];
  nextBefore: string | null;
  nextAfter: string | null;
};

/** An entrant id, with one entry, or an id with their entries and how they show if they win. */
export type Entrant =
  | string
  | {
      entrantId: string;
      /**
       * Their number of entries, a whole number from 1. Leave it out and it's
       * 1. Entries are chances: 5 entries is five times as likely to be picked
       * as 1.
       */
      entries?: number;
      /** Up to 40 characters. */
      displayName?: string;
      /** https, up to 2,048 characters. */
      avatarUrl?: string;
      /**
       * A wallet address to show for them on public pages, shortened, as sent:
       * any chain, up to 128 characters. Display only, never used to pay them.
       * Keep `entrantId` a private id, not this address.
       */
      walletAddress?: string;
    };

/**
 * One event that earns an entrant entries, for `entries.increment()`. The
 * `eventId` names the event (an order id, a referral id, or a UUID made once
 * when it happens), and must be the same on every retry or redelivery, so
 * Prizerail can ignore repeats. Never make it per attempt.
 */
export type EntrantEvent = {
  entrantId: string;
  /** Entries this event adds, a whole number from 1. Leave it out and it's 1. */
  entries?: number;
  eventId: string;
  /** Up to 40 characters. Replaces the stored one when the event is first counted. Empty keeps it. */
  displayName?: string;
  /** https, up to 2,048 characters. Replaces the stored one when the event is first counted. Empty keeps it. */
  avatarUrl?: string;
  /**
   * A wallet address to show for them, any chain, up to 128 characters.
   * Replaces the stored one when the event is first counted. Empty keeps it.
   * Display only, never used to pay them.
   */
  walletAddress?: string;
};

export type SendEntriesResponse = {
  drawing: DrawingRef;
  /** Entrants in this request that were new, changed or the same. */
  added: number;
  updated: number;
  unchanged: number;
  /** The drawing's entrants so far. */
  entrantCount: number;
  /** The drawing's total entries so far. */
  totalEntries: number;
  /** Increment mode: events this campaign had already seen, so ignored. */
  duplicates?: number;
};

export type SentEntrant = {
  entrantId: string;
  /** Their number of entries. */
  entries: number;
  displayName: string | null;
  avatarUrl: string | null;
  walletAddress: string | null;
  /** Place in the locked list. Null until the cutoff. */
  position: number | null;
  receivedAt: string;
};

export type EntriesPage = {
  drawing: DrawingRef & { status: DrawingStatus };
  entrantCount: number;
  totalEntries: number;
  /** In arrival order, the order the list locks in. */
  entrants: SentEntrant[];
  /** Pass as `after` for the next page. Null on the last. */
  next: string | null;
};

export type Guarantee = {
  id: string;
  period: number;
  periodStart: string;
  periodEnd: string;
  status: GuaranteeStatus;
  amountCents: number | null;
  drawing: {
    id: string;
    number: number | null;
    status: DrawingStatus;
    entrants: number | null;
    winner: string | null;
    displayName: string | null;
    /** The latest wallet address sent for the winner in the period. */
    walletAddress: string | null;
  } | null;
};
