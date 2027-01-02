![Agent Watch — a red service bell marked with quotation marks](art/cover.jpg)

# Agent Watch

Your buying guide says the $45 starter kit ships free. Your FAQ says the same about the $60 bundle. The store raises its free shipping minimum from $35 to $50. Which sentence needs an edit?

**Agent Watch puts the starter kit in your review queue.** Both citations read the same field. Only one crossed its threshold.

```text
1 pending
#1 failed · afternoon · Buying guide §2 — The $45 starter kit ships free.
  store.json#/shipping/freeFromUSD   lte 45
  35 (passes) → 50 (fails)
```

The store is fictional. Run this free example offline with Node.js 22 or newer. No dependencies or API keys.

```sh
git clone https://github.com/deepsearchapp/agent-watch.git
cd agent-watch
node src/cli.js demo
node src/cli.js demo --json
```

To give it to your agent as a skill, run `npx skills add deepsearchapp/agent-watch` in your project.

[Agent instructions](SKILL.md) · [MIT](LICENSE) · Built by [DeepSearch](https://deepsearch.app)

## Keep a local inbox

Copy the examples into a fresh directory. Each `check` reads the sources once and saves the latest readings and pending alerts alongside the watch file. Run it again when the data changes.

```sh
work=$(mktemp -d)
cp examples/watches.json examples/store.json "$work/"
node src/cli.js check "$work/watches.json"
cp examples/updated.json "$work/store.json"
node src/cli.js check "$work/watches.json" --json  # exits 2
node src/cli.js inbox "$work/watches.json"        # still pending
node src/cli.js ack "$work/watches.json" 1        # after review
```

The alert keeps both readings even if the price changes again. Acknowledging #1 removes only that alert. The current check still says `fails` until the minimum drops to $45 or below. That transition creates a new alert. The CLI never edits your guide.

## Subscribe to a public source

[This subscription](examples/live.json) checks the latest Agent Detective release on GitHub. The first successful poll establishes a baseline. Run the same command later to see whether the tag changed.

```sh
node src/cli.js check examples/live.json --allow api.github.com --json
node src/cli.js inbox examples/live.json
```

## Watch a web page

Many shops and other sites repeat what a page says as JSON for search engines, such as the price of a product or the date of an event. `read` lists these values, each with its pointer. Try it with a fictional shop page.

```sh
node src/cli.js read examples/kettle.html
```

Its last lines are the ones to watch:

```text
/@type=Product/offers/price   "34.90"
/@type=Product/offers/priceCurrency   "USD"
/@type=Product/offers/availability   "https://schema.org/InStock"
```

Use `read` with the address of a real page. It can list hundreds of values, such as pictures and reviews, so search for `price` or `availability`. Put the address and a pointer into [your list](#write-a-subscription). To hear when the price drops below 30, use the rule `gte` with the target `"30.00"`. To hear when the kettle sells out, use `eq` with `"https://schema.org/InStock"`.

- **Compare the values with the page.** They can be older than the price you see, or belong to another size or colour. If a shop shows other prices in other countries, watch the currency, too.
- Only the JSON-LD that the site sends is read. Scripts don't run. If a page has none, `read` and `check` say so. Then look for a JSON feed or API of the site. [Git for Facts](https://github.com/deepsearchapp/git-for-facts) can track a value in the page's text.
- `read` works for JSON sources, too. Some shops send JSON instead of the page when a program asks for it.

## Check on a schedule

For recurring checks, call `check` from your own scheduler. With `--quiet`, it prints nothing as long as it exits 0, so you only hear about alerts and sources it couldn't read. For example, this crontab polls daily at 09:00 in the scheduler's time zone and mails you whatever `check` prints. Replace the address and both paths.

```text
MAILTO=you@example.com
0 9 * * * cd /absolute/path/to/agent-watch && /absolute/path/to/node src/cli.js check examples/live.json --quiet --allow api.github.com
```

Every check repeats an alert until you acknowledge it. The last line of the mail has the command for that. cron can only send mail if the computer is set up for it, so let one alert through to see whether it arrives.

Agent Watch runs once per invocation. A persistent local disk keeps the queue between runs. It sends no notifications itself. To stop polling, remove your scheduled entry. Changes between polls can be missed.

## Write a subscription

Save an array like this in a new JSON file. Each citation identifies the passage to revisit. If you have none and only want to hear about something, write your wish there, such as "Tell me when the kettle costs less than $30." Write the rule against the **source value**. Here the minimum must be less than or equal to the kit price.

```json
[
  {
    "id": "starter",
    "citation": "Buying guide §2 — The $45 starter kit ships free.",
    "source": "store.json",
    "pointer": "/shipping/freeFromUSD",
    "rule": "lte",
    "target": 45
  }
]
```

| Rule | Target | Alert |
| --- | --- | --- |
| `changes` | Omit | The selected value or its type changes |
| `eq` | String, number or boolean | Equality fails or returns |
| `lt` | Number or decimal in quotes | Value reaches the target or rises above it, or returns below it |
| `lte` | Number or decimal in quotes | Value rises above the target or returns to it or below |
| `gt` | Number or decimal in quotes | Value drops to the target or falls below it, or returns above it |
| `gte` | Number or decimal in quotes | Value falls below the target or returns to it or above |

- Supply 1–100 subscriptions with unique IDs of 1–64 letters (ASCII), digits, underscores or hyphens. Each distinct source string is read once per poll.
- Choose a JSON Pointer such as `/plans/name=Pro/limit`. In a list, `name=Pro` stands for the one entry whose `name` is `Pro`. If none or several match, the result is `unknown`. A position such as `/plans/0/limit` works too, but another entry can move there. That is what you want for the newest entry of a list, such as today's exchange rate in `/0/rate`. With `/date=2027-01-02/rate` you would watch that one day. Escape a slash as `~1` and a tilde as `~0`. Pick a stable field with known units.
- Use ordinary UTF-8 JSON files or web pages with JSON-LD, up to 16 MiB. Paths are relative to the watch file and must stay beneath its directory. Strings must be nonblank, up to 512 UTF-16 units without control or formatting characters. Numbers use JavaScript precision up to ±(2⁵³ − 1). Prefer integer cents. Avoid duplicate keys since JSON parsing retains the last value.
- Edit the list whenever you need to. A subscription keeps its history as long as its `id`, `source`, `pointer`, `rule` and `target` stay the same. If one of them changes, the next check is its first. Alerts from before the edit stay in the queue until you acknowledge them.
- Write the target the way the source writes the value. Many shops give prices as text like `"16.99"`. Compare those with `"target": "20.00"` instead of `20`. If one is text and the other a number, the result is `unknown` and says so.
- HTTPS requires a reviewed, canonical URL with no credentials, port or fragment. Parameters such as `?format=json` are fine. One that can hold a secret, such as `api_key` or `token`, is refused, because the state file and the output contain the address. Repeat `--allow HOST` for each exact hostname on every check. Only HTTP 200 is read. Redirects are not followed, but the result names the new address so that you can review it and put it in the list. Requests time out after 10 seconds each and run sequentially. Public APIs can rate-limit you.

## Read the output

Use `--json` for a single object. `checks[].after` gives the current status and value or reason. `pending[]` gives each alert's number, time, event, citation, source, pointer, rule and before/after readings. Times refer to the start of a poll. The demo uses fixed labels.

- A failed first comparison alerts immediately. Repeated failures stay quiet until the result changes. Events are `failed`, `restored` or `changed`.
- `read` gives `values`, a list of pointers and values.
- A missing field, unreadable source, null, invalid value or comparison type mismatch produces `unknown` and one `unavailable` alert per affected subscription. The first valid reading after that emits `recovered`. Inspect the new result, which may still fail. `lastValid` holds the reading from before the outage, so compare the two to see whether the value changed in between.
- `check` and `inbox` exit **3** for any current unknown, otherwise **2** for pending alerts or **0** for an empty queue. An empty queue can include acknowledged failures. Inspect every check before relying on a claim. Successful `demo` and `ack` exit **0**. Errors exit **1** with an `error` field in JSON mode.

## Storage and trust

Use a trusted local directory. The file `FILE.watch-state` contains citations, source locations, selected values and unacknowledged events in plaintext. Keep it out of Git and shared logs. A checksum detects accidental edits. Anyone who can rewrite local files can also rewrite that checksum.

Writes use a temporary file and rename. If another writer holds `FILE.watch-state.lock`, retry later. A check that was stopped halfway leaves its lock behind. The next one replaces it. If the lock came from another machine or container, that takes 20 minutes. Keep a backup. Losing state resets the baseline and alert numbers. Review and acknowledge events regularly to bound disk use.

Review every path and host yourself. The allowlist is an opt-in for trusted destinations. It does not filter DNS answers or isolate internal networks. Requests go through the proxy in `HTTPS_PROXY` if there is one. If a cloud session limits network access, allow each host there too. Remote hosts receive your request and IP address. Avoid secrets in paths and inputs. The tool checks only the selected fields. It cannot validate source accuracy, currency, geography, exceptions or the wording of a claim.

## Install from a release

Download the archive and SHA256SUMS from [v1.4.0](https://github.com/deepsearchapp/agent-watch/releases/tag/v1.4.0) into an empty directory.

```sh
grep 'tgz$' SHA256SUMS | shasum -a 256 -c -
npm install --offline --ignore-scripts --no-audit --no-fund --prefix . ./deepsearchapp-agent-watch-1.4.0.tgz
./node_modules/.bin/agent-watch demo
```

Run `npm test` in the source checkout for the offline suite. The cover uses an AI-generated image of a service bell.
