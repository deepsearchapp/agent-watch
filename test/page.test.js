import test from "node:test";
import assert from "node:assert/strict";
import { pageFacts } from "../src/page.js";
import { poll, values } from "../src/watch.js";

const block = (data, type = "application/ld+json") =>
  `<script type="${type}">${JSON.stringify(data)}</script>`;

test("the facts of a web page come from all its JSON-LD and nothing else", () => {
  const product = { "@type": "Product", offers: { price: "34.90" } };
  const html = `<!doctype html><!-- ${block({ old: 1 })} --><title>${block({ title: 1 })}</title>
    ${block({ "@context": "https://schema.org", "@graph": [{ "@type": "WebPage" }, product] })}
    <p title="${"<script type='application/ld+json'>{}</script>"}">34.90</p>
    <textarea>${block({ example: 1 })}</textarea><!-->
    ${block([{ "@type": "Brand" }, [{ "@type": "Thing" }], null, 5])}
    ${block({ state: 1 }, "application/json")}<script>const a = "<!--"</script>
    <SCRIPT data-a="a > b" TYPE=application/ld&#x2B;json;charset=utf-8>{"@type":"Event"}</SCRIPT >
    <script type="application/ld+json">{"broken": }</script>
    <script type="application/ld+json">{"cut": "off"`;
  assert.deepEqual(pageFacts(html), [
    { "@type": "WebPage" },
    product,
    { "@type": "Brand" },
    { "@type": "Thing" },
    { "@type": "Event" },
  ]);
});

test("every value that can be watched is listed with a pointer to it", async () => {
  const document = [
    { "@type": "Product", sku: "k", offers: [{ "@type": "Offer", price: 5 }] },
    { "@type": "Brand", name: "a/b~c", "odd/key~": true },
    { plans: [{ name: "Pro", sku: 7 }, { name: "Pro", sku: 8 }, "text"] },
    {
      cycles: [
        { cycle: "22", eol: "2027" },
        { cycle: "24", eol: "2028" },
      ],
    },
    { quoted: [{ name: 'a "b"' }, { name: "c" }, { name: "c" }], "a=b": 1 },
    { rates: [{ date: "2027-01-02", rate: 1.06 }], plan: [{ id: 1, n: 2 }] },
    { none: null, large: 2 ** 60, long: "x".repeat(600), blank: " " },
  ];
  const found = values(document);
  assert.deepEqual(
    found.map(({ pointer }) => pointer),
    [
      ...["/@type=Product/@type", "/@type=Product/sku"],
      "/@type=Product/offers/@type=Offer/@type",
      "/@type=Product/offers/@type=Offer/price",
      ...["/@type=Brand/@type", "/@type=Brand/name", "/@type=Brand/odd~1key~0"],
      ...["/2/plans/sku=7/name", "/2/plans/sku=7/sku"],
      ...["/2/plans/sku=8/name", "/2/plans/sku=8/sku", "/2/plans/2"],
      ...["/3/cycles/cycle=22/cycle", "/3/cycles/cycle=22/eol"],
      ...["/3/cycles/cycle=24/cycle", "/3/cycles/cycle=24/eol"],
      ...["/4/quoted/0/name", "/4/quoted/1/name", "/4/quoted/2/name", "/4/a=b"],
      // The date would be another one tomorrow.
      ...["/5/rates/0/date", "/5/rates/0/rate", "/5/plan/id=1/id"],
      "/5/plan/id=1/n",
    ],
  );
  const list = found.map(({ pointer }, i) => {
    return {
      id: "n" + i,
      citation: "x",
      source: "s",
      pointer,
      rule: "changes",
    };
  });
  const { checks } = await poll(list, null, () => ({ document }), "now");
  assert.deepEqual(
    checks.map(({ after }) => after.value),
    found.map(({ value }) => value),
  );
});

test("pages and documents built to be slow do not hang", () => {
  const start = performance.now();
  for (const part of [
    ...["<", "<!--", "<!-->", "<script", "<script>", "<a b='", '<a b="', "</"],
    ...["<script type='application/ld+json'>", "<script></scrip", "<title>"],
    block({ a: 1 }),
  ])
    pageFacts(part.repeat(4000000 / part.length));
  pageFacts(block("x").replace('"x"', "[".repeat(1000000)));
  values(Array.from({ length: 200000 }, (_, id) => ({ id, name: "x" })));
  values(JSON.parse('{"a":'.repeat(100000) + "1" + "}".repeat(100000)));
  assert.ok(performance.now() - start < 15000);
});
