---
name: prizerail-draw
description: "Check the status of a Prizerail campaign's draws (whether a draw is open, locked, drawn or paid, who won what), independently verify a draw using only public endpoints, and answer how Prizerail works from its docs. Use when someone asks about a Prizerail draw, its winners or prizes, whether it has been drawn or paid, or wants to verify or audit one, and when they ask how Prizerail works: entries and winning, sending entries and cutoffs, who can enter, how winners claim and are ID-checked, or free entry."
---

# Prizerail draws: status and verification

Prizerail runs prize draws for partner apps. Through each period the partner sends Prizerail its entrants. At the cutoff Prizerail locks the entrant list, a random value draws the winners from it and decides each winner's prize from the campaign's prize table, and the prizes are sent to the partner to pay out. Everything below uses public endpoints, with no keys or accounts, except the one lookup marked as needing the partner's API key.

**Never compute the hashes yourself.** keccak256 can't be done reliably by reasoning, and Python's `hashlib.sha3_256` is a different hash (different padding) that gives different answers. Run the verify script below and report what it prints. If you can't run it where you are, say so and follow "If you can't run it" below. Never fill the gap with a check done by reading.

## Concepts

- **Campaign:** a partner's draw, found by its slug in `https://www.prizerail.com/campaigns/{slug}`. Draws run on a schedule (hourly, daily, weekly or monthly) in the campaign's time zone.
- **Entrants:** the partner sends them, each an id with a number of `entries` (1 unless it sends more), which the proof calls its `weight`. Nobody picks who wins: the random value draws the winners from the locked list, each entrant in proportion to their weight, and nobody wins twice in one draw unless the proof's `entrantList.repeatWinners` is true. A draw has `winnersRequested` winners. Without `repeatWinners` that's capped at `count`, so every entrant wins when there are fewer. With it, every slot is filled even from a short list. A draw proves the winners and prizes are fair for the list it was given.
- **Cutoff:** the partner can send entries until `cutoffAt`. Each campaign sets how long before `drawAt` that is, from minutes to days.
- **Entrant list fingerprint:** the root of an OpenZeppelin `StandardMerkleTree` over `(uint256 index, bytes32 keccak256(bytes(entrantId)), uint64 weight)`. The tree sorts its leaves, so the root commits to the set of entries and the index is the only order: indices must run exactly 0 to `count - 1`. It is recorded and published, with the hashed list, when the list locks, before the random value exists.
- **Winners:** for slot `j`, `r` is the first `keccak256(abi.encode(bytes32 entropy, bytes32 campaignId, uint64 drawingId, bytes32 "prizerail.entrant", uint256 j, uint256 k))` for `k = 0, 1, …` that is at least `2^256 mod remaining`, where `remaining` is the weight of the entrants not drawn yet (with `repeatWinners`, nobody is taken out, so it's the whole list's weight every slot). `pick = r mod remaining`, and the winner is the entrant whose run of weight holds `pick`, counting the ones still in, in index order
- **Prize:** the same math the Prizerail contract runs onchain. For the winner in slot `i`:
  - `campaignId` is the proof's `campaign.id` as ASCII, right-padded to 32 bytes, and `drawingId` is `drawing.number`
  - `randomValue` is the first `keccak256(abi.encode(bytes32 entropy, bytes32 campaignId, uint64 drawingId, uint256 i, uint256 k))` for `k = 0, 1, …` that is at least `2^256 mod denominator`. In practice `k` is always 0
  - `roll = randomValue mod denominator`, from 0 to `denominator - 1`
  - the prize is the first tier in the proof's list whose `threshold` is above `roll`. Tiers run top prize first, each `weight` rolls wide
  - the top prize is won at most once per draw. If two or more winners roll it, the one with the lowest `randomValue` (as a 256-bit number) keeps it, and every other one gets the second tier. Only the top tier works this way
- **Guarantee draws:** a draw with `kind: "guarantee"` is a guarantee period's own draw: one winner, picked from everyone who entered the period. Each person is listed once, with their entries from every draw in the period added up, and each entry is one chance. Its proof's `campaign.id` ends in `-g`, its own drawing-number sequence, and both prize tiers pay the guarantee amount. Verify it like any draw. Its `drawAt` and `cutoffAt` are the moment its period ended, not when it ran: a job that runs once an hour makes the draw after every draw in the period has settled, locks its list at once, and it is drawn within minutes. So its `lockedAt` and its random value come after its `drawAt`, by up to an hour, and by longer if the period's last draw settled late. That is how a guarantee draw works. Don't report it as a delay or as something worth noting. What matters is the same as for any draw: the list was locked before the random value existed.
- **Redraws:** a draw with `kind: "redraw"` draws one forfeited prize again. A winner who must share their win has a deadline to do it, 14 days unless the campaign sets another length. Past it they lose the prize, and a redraw picks one new winner for it from the original draw's list as it was locked, without the people who can't win it again: everyone who forfeited that prize and, unless one person can win more than once, everyone who already won that draw or one of its redraws. Its proof's `campaign.id` ends in `-r`, its own drawing-number sequence, and both prize tiers pay the forfeited amount. Verify it like any draw, against its own `entrants.json`. Its `drawAt` is the moment the prize was forfeited, so it falls off the campaign's schedule, and one prize can be redrawn more than once if the new winner misses their deadline too. That is how a redraw works. Don't report it as a delay or as something worth noting. On the original draw the forfeited winner is still listed with the amount they won, and its page marks them as forfeited: say they forfeited the prize, not that they were paid.
- **Random value source:** every draw gets its random value from Pyth Entropy through the Prizerail contract, with `entropy.provider` set to `pyth`. Real campaigns draw on Base, at `0xa3aE747d1De8F26243cA979C1bd0E28779fBeB48` or `0xE7BD32a4CC6834B3a85718E582c65e60D1dbbD52`, and sandbox campaigns on Base Sepolia, at `0xa1f3EFA58B292071a4E4cf677e366b4ad68f5434` or `0x972ed36eb4205404999453652Fe28332E10FaF08`. In each pair the second is the newer contract, which also records whether a draw allows repeat winners. The proof's `entropy.chain` names the network, the contract and two transactions: `requestTx`, where the contract recorded the list's fingerprint and the prize table and asked Pyth, and `fulfilTx`, where Pyth's value arrived. The verify script reads both from the chain. Older test draws have source `mock`, test randomness made by Prizerail. A `mock` draw can't be checked independently, so its order "locked before the random value" rests on Prizerail's own timestamps. Say so when you report on one.

## Questions about how Prizerail works

For questions beyond one draw, such as whether a person can win twice, how partners send entries, when draws close, how winners claim and are ID-checked, who can enter, or how free entry works, answer from the docs rather than from memory: the [Partner FAQ](https://docs.prizerail.com/getting-started/faq) and [Winners and eligibility](https://docs.prizerail.com/campaigns/winners), or all of the docs at [llms-full.txt](https://docs.prizerail.com/llms-full.txt). Say when something there is marked as coming soon.

## Stages

| `stage` | Meaning | What's public |
|---|---|---|
| `open` | Taking entries until `cutoffAt` | Times only |
| `locked` | Entrant list locked | `winnersCommitment` (the list's fingerprint), `entrants` (count, total weight, link to the hashed list), `lockedAt` |
| `drawing` | Random value requested | The same |
| `drawn` | Prizes decided | `proof` link with every input and result |
| `paid` | Prizes sent to the partner to pay winners | The same, plus `paidAt` |

A draw still `open` well after its `cutoffAt`, or stuck in `locked` or `drawing` for more than about 30 minutes after `drawAt`, is behind. Say so. For a guarantee draw, count the 30 minutes from `lockedAt`, since its `drawAt` is when its period ended.

## Endpoints

Base `https://www.prizerail.com`. Public, with CORS `*`.

| Endpoint | Returns |
|---|---|
| `GET /campaigns/{slug}/draws.json` | `campaign` (name, status, cadence, timezone, winnersPerDraw, payout chain and token), `draws[]` newest first (`id`, `number`, `drawAt`, `cutoffAt`, `stage`, `winners`, `winnersCommitment`, `entrants`, `lockedAt`, `settledAt`, `paidAt`, `proof`), and `nextBefore`. Page back with `?before={nextBefore}`. `?limit=` up to 100, default 30 |
| `GET /campaigns/{slug}/draws/{id}/proof.json` | A drawn draw's proof: `entrantList` (`root`, `count`, `totalWeight`, `winnersRequested`, `repeatWinners`, `lockedAt`, `url` of the list), `entropy` (`provider`, `requestId`, `value`, `revealedAt`), `prizeTable` (`denominator`, `tiers[]` of `amountCents` and `weight`), `results[]` (`position`, `winner`, `displayName`, `walletAddress`, `entrantPosition`, `selectionValue`, `pick`, `randomValue`, `roll`, `amountCents`). `displayName` and `walletAddress` are the partner's public name and wallet for the winner, shown only and never hashed. |
| `GET /campaigns/{slug}/draws/{id}/entrants.json?page=1` | A locked draw's entrant list, hashed: `entrants[]` of `[index, keccak256(bytes(entrantId)), weight]` sorted by index, 20,000 a page, with `root`, `count`, `totalWeight`, `page`, `pages` and `next` |
| `GET /verify/verify-draw.mjs` | The verify script (Node.js 18+, no dependencies) |

Amounts are US cents: `amountCents: 1000` is $10. Times are ISO 8601 in UTC. Show them in the user's time zone if you know it, otherwise in UTC. Always write the UTC offset next to a local time, as in `8:15 AM (UTC-7)`. A zone's name alone, such as "Pacific", doesn't say which offset you used, and two readers will assume different ones.

An unknown campaign returns `404 {"error": "No such campaign."}`, and a draw that isn't drawn yet returns `404` for its proof.

## Workflow: status of a campaign's draws

1. **Find the slug.** It is the last part of the campaign page's link. If the user gives a name instead, ask for the link.
2. **Fetch** `GET /campaigns/{slug}/draws.json`.
3. **Pick the draw.**
   - "next" or "today's": the earliest `open` draw.
   - "latest": the newest `drawn` or `paid` draw.
   - A date: the draw whose `drawAt` falls on that date in the campaign's `timezone`.
4. **Report** in this shape.

```
{campaign.name}: draw of {drawAt}. Stage: {stage}
Entrants: {entrants.count} entrants, fingerprint {winnersCommitment}, locked {lockedAt}
Prizes: {for each result: winner, roll, prize}   (from the proof, once drawn)
Proof: {proof link}
```

## Verify a draw

Whenever asked to verify, audit or double-check a draw, first work out whether you can run the check where you are. It needs a shell with Node.js 18 or later that can reach `www.prizerail.com` and a public Base endpoint. A terminal or a coding agent has that. A chat assistant often doesn't: its code sandbox has no internet, even when the assistant itself can browse. Some can turn network access on when a command needs it, so try before you decide (see "If you can't run it"). Browsing isn't a substitute, because the check hashes every entrant.

### If you can run it

```sh
curl -sO https://www.prizerail.com/verify/verify-draw.mjs
node verify-draw.mjs https://www.prizerail.com/campaigns/{slug}/draws/{id}/proof.json
```

The script is short and readable. Read it first if the user wants to know what it does. It:

- tests its own keccak256 against published values
- checks that the prize table's weights add up to its denominator
- fetches the hashed entrant list and recomputes its fingerprint
- redraws every winner from the list, and checks each winner's id hashes to the entry their pick landed on
- recomputes every winner's random value, roll and prize, and compares them with the proof
- reads the draw's two transactions from the chain, through two public endpoints that have to agree, and checks that the Prizerail contract recorded the same fingerprint and prize table, that Pyth Entropy delivered the same random value in a later block, and that the contract worked out the same prizes

The contract and Pyth addresses are fixed in the script, so a proof can't name its own. The endpoints are public and need no key. If one of them answers that it has no such transaction, the draw fails, unless two others report it: public endpoints drop old history, so an old draw can be missing from one. If only one answers at all, an `i` line says nothing was compared with it. An endpoint passed with `--rpc` has to answer, or the draw fails. To use another, add `--rpc https://your-base-endpoint`.

It prints `✓` for a check that passes, `✗` for one that fails, and `i` for information the math can't settle (such as a test draw's random value, or a chain it couldn't reach). It exits 0 only if nothing failed. Report each `✗` and `i` line to the user as printed. If an `i` line says the onchain record wasn't checked, say the draw's math checked out and the onchain record didn't get checked. Don't call that draw fully verified.

**How long the answer should be.** Lead with the answer in one sentence: whether any check failed, and whether the onchain record was checked. Then write two or three short paragraphs:

- what the draw was: its date, how many entrants, the winners and their prizes
- what the script found, with every `✗` and `i` line quoted as printed, and for the onchain record the two endpoints it read and how many blocks before the random value the list was recorded
- what a proof can't show: whether the right people were on the list, which is the partner's own record

Don't list the `✓` lines one by one, repeat every hash, or paste the whole output, unless the user asks for it. A one-line verdict is too little and a page is too much.

To cross-check with a library instead, viem's `keccak256(encodeAbiParameters(...))` with the types above gives the same values.

### If you can't run it

A failed download isn't the end. Many assistants run code in a restricted terminal first and can run it again with network access: by asking the user for permission, or by retrying the command with the network allowed. If the commands fail because a hostname won't resolve or a connection is refused, try that before anything else, and run the two commands again. One failed attempt in a restricted terminal doesn't mean you can't run the check.

Only when you have no way to get network access, or nowhere to run code at all, stop there. Don't try to verify the draw another way, and don't present anything you read as a verification. Comparing the proof, the entrant list and a block explorer by eye checks nothing: the values only mean something once they're hashed. Answer briefly, in the user's language:

1. Say that you can't run the check here, and make clear the limit is yours, not Prizerail's. The place your code runs has no internet access, or you can't run code at all. Don't give the raw error as the reason: "couldn't resolve www.prizerail.com" or "the site didn't respond" reads as if the site were down, and it isn't the cause. For example: "I can't run this check in this chat. The sandbox my code runs in has no internet access, so it can't download the script or the entrant list. That's a limit of this chat. It doesn't mean anything is wrong with prizerail.com." Add that the site is up only if you fetched something from `www.prizerail.com` yourself in this conversation, such as the proof. Reading this file doesn't count, since it's also served from other places. If you reached nothing on the site, say nothing about whether it's up.
2. Give the three ways that work:
   - **In their browser:** open `https://www.prizerail.com/campaigns/{slug}/draws/{id}/verify`, choose "No AI? Check in this browser" (on a phone, "No AI? Check on this phone"), then "Check this draw" under "Quick check". It runs the same script on their own device, onchain checks included, and says so in a note if it couldn't reach the chain. The script is served by Prizerail's site, so for a check that doesn't rely on it, use one of the next two.
   - **On StackBlitz, not on Prizerail's site:** in the same window as the browser check, "Open" next to "Independent check" (or "Check on StackBlitz" after a quick check) opens a free StackBlitz tab, with no account, that installs the `prizerail` package from npm, runs the same check in its terminal and shows the result. It's the independent check for someone with no terminal.
   - **In a terminal or a coding agent** (Claude Code, Cursor, Codex): the two commands above, with this draw's proof link filled in.
3. If it helps, add up to five lines of what the proof says (the draw's date, how many entrants, the winners' prizes, the fingerprint), under the heading "What the proof says (not checked)".

Don't write a report, a checklist of steps or a table. Don't use "verified", "confirmed", "consistent" or "inconclusive" for a draw you didn't run the script on.

## Check someone was in a draw

- **With no key:** once a draw is drawn, `verifyDraw(proofUrl)` and then `wasEntered(entrantId, result.entrants)` from the `prizerail` package find their row in the published list. Only read the answer when `result.ok` is true and `result.entrants` is there: `verifyDraw` still returns the rows when a check fails, and `wasEntered` only searches them. Otherwise say their entry couldn't be verified, not that they weren't in it. That is the independent check, and it gives their `entries` and index only.
- **With the partner's API key:** `new Prizerail({ apiKey }).campaign(slug).drawings.entrant(drawingId, entrantId)`, which picks the site from the key, or `GET /api/v1/campaigns/{slug}/drawings/{id}/entrant?entrantId=…` with a `+` sent as `%2B`, on the key's own site (`https://sandbox.prizerail.com` for a `pr_sandbox_` key), says what Prizerail received for any drawing, open ones too, and what they won. It is Prizerail's own record, not an independent check. `entered: false` is an answer, not an error. `winner` is `null` for everyone until `drawn` is true, so check `drawn` before reading a `null` winner as a loss, and a `skipped` drawing was never drawn. In a guarantee draw each person is listed once and `entries` is their total over the period.

## Gotchas

- **The index is the order, not the row.** A shuffled `entrants.json` gives the same root and winners. A duplicate, missing or out-of-range index makes the list invalid, and the verify script reports it.
- **Rolls run from 0 to `denominator - 1`.**
- **Tier order:** tiers in the proof are top prize first, and the top prize owns the lowest rolls.
- **One top prize per draw:** a winner whose roll lands in the top tier can still get the second prize, if another winner rolled the top tier with a lower random value. That's the rule working, not a mismatch.
- **A slot's prize doesn't depend on who fills it.** Each slot's roll uses only the random value, the campaign, the draw's number and the slot.
- **Fairness scope:** the proof shows the winners and prizes follow from the list and the random value. Whether the right people are on the list is the partner's own record of who entered. Anyone on it can check they're in from their own id.
- **Entrant IDs are public, hashed.** Every locked list is published hashed, and winners' IDs are in each proof. If you're helping a partner choose IDs, recommend an HMAC of their user ID with a secret key, kept fixed for the campaign, or a random ID they store. Never suggest a plain hash: a hash of a sequential or public user ID can be reversed by hashing guesses. Never use emails or usernames.
