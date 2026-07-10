import assert from "node:assert/strict";
import test from "node:test";

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);

  return worker.fetch(
    new Request("http://localhost/", {
      headers: {
        accept: "text/html",
        "user-agent": "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
        "x-forwarded-host": "play.moss-stone.example",
        "x-forwarded-proto": "https",
      },
    }),
    {
      ASSETS: {
        fetch: async () => new Response("Not found", { status: 404 }),
      },
    },
    {
      waitUntil() {},
      passThroughOnException() {},
    },
  );
}

function attributes(tag) {
  return Object.fromEntries(
    [...tag.matchAll(/([:\w-]+)="([^"]*)"/g)].map((match) => [
      match[1],
      match[2],
    ]),
  );
}

function metaContent(html, key, value) {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    if (attrs[key] === value) return attrs.content;
  }

  return undefined;
}

function linkHref(html, rel) {
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    if (attrs.rel === rel) return attrs.href;
  }

  return undefined;
}

test("server-renders the Moss and Stone launch shell", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);

  const html = await response.text();
  assert.match(html, /<html[^>]*lang="ko"/i);
  assert.match(html, /<title>MOSS &amp; STONE/);
  assert.equal(
    metaContent(html, "name", "description"),
    "채집하고, 만들고, 첫 밤을 견디는 오리지널 브라우저 복셀 생존 게임.",
  );
  assert.equal(metaContent(html, "name", "theme-color"), "#18221b");
  assert.equal(metaContent(html, "property", "og:type"), "website");
  assert.equal(metaContent(html, "property", "og:locale"), "ko_KR");
  assert.equal(
    linkHref(html, "canonical"),
    "https://play.moss-stone.example/",
  );
  assert.equal(
    metaContent(html, "property", "og:url"),
    "https://play.moss-stone.example/",
  );
  assert.equal(
    metaContent(html, "property", "og:image"),
    "https://play.moss-stone.example/og.png",
  );
  assert.equal(
    metaContent(html, "name", "twitter:card"),
    "summary_large_image",
  );
  assert.match(html, /새 월드/);
  assert.match(html, /이어하기/);
  assert.match(html, /조작법/);
  assert.match(html, /채집하고, 만들고, 첫 밤을 견디세요/);
  assert.doesNotMatch(
    html,
    /codex-preview|react-loading-skeleton|Your site is taking shape|\/favicon\.svg|\/file\.svg|\/globe\.svg|\/window\.svg/,
  );
});
