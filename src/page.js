// Reads the attributes of a tag and finds its end. A value in quotation marks can contain a >.
function readTag(html, at) {
  const attribute =
    /[\s/]*([^\s=>/][^\s=>/]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/y;
  const attrs = {};
  attribute.lastIndex = at;
  for (let found; (found = attribute.exec(html));) {
    at = attribute.lastIndex;
    attrs[found[1].toLowerCase()] ??= found[2] ?? found[3] ?? found[4] ?? "";
  }
  const end = html.indexOf(">", at);
  return { attrs, end: end < 0 ? html.length : end + 1 };
}

// What stands between these tags is text, even if it looks like another tag.
const raw = new Set(
  "iframe noembed noframes noscript script style template textarea title".split(
    " ",
  ),
);
const jsonLd = /^\s*application\/ld(?:\+|&#x2b;|&#43;|&plus;)json\s*(?:;|$)/i;

const entries = (data) =>
  [data]
    .flat(Infinity)
    .filter((item) => item && typeof item === "object")
    .flatMap((item) =>
      Array.isArray(item["@graph"]) ? entries(item["@graph"]) : item,
    );

// Many pages repeat their facts as JSON for search engines, such as the price of a product.
// Collects them in one list, in which /@type=Product/offers/price leads to the price.
export function pageFacts(html) {
  const facts = [];
  let at = 0;
  while ((at = html.indexOf("<", at)) >= 0) {
    if (html.startsWith("<!--", at)) {
      const end = html.indexOf("-->", at + 2);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    const start = /<(\/?)([a-z][^\s/>]*)/iy;
    start.lastIndex = at;
    const found = start.exec(html);
    if (!found) {
      at++;
      continue;
    }
    const tag = found[2].toLowerCase();
    const { attrs, end } = readTag(html, start.lastIndex);
    at = end;
    if (found[1] || !raw.has(tag)) continue;
    const close = new RegExp("</" + tag + "(?=[\\s/>])", "gi");
    close.lastIndex = end;
    at = close.exec(html)?.index ?? html.length;
    if (tag !== "script" || !jsonLd.test(attrs.type)) continue;
    try {
      facts.push(...entries(JSON.parse(html.slice(end, at))));
    } catch {
      // Search engines skip a broken one too.
    }
  }
  return facts;
}
