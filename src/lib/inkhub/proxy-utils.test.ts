import assert from "node:assert/strict";
import test from "node:test";
import {
  getPublicOrigin,
  injectTokenScript,
  isTextContent,
  rewriteAbsolutePaths,
  rewriteApiUrls,
  rewriteRootAssets,
} from "./proxy-utils";

test("getPublicOrigin: prefers forwarded HTTPS origin behind a proxy", () => {
  const previousNextOrigin = process.env.NEXT_PUBLIC_APP_URL;
  delete process.env.NEXT_PUBLIC_APP_URL;
  const headers = new Headers({
    "x-forwarded-host": "app.example.com",
    "x-forwarded-proto": "https",
  });

  try {
    assert.equal(getPublicOrigin("http://internal:3000", headers), "https://app.example.com");
  } finally {
    if (previousNextOrigin === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = previousNextOrigin;
  }
});

test("getPublicOrigin: upgrades non-local HTTP origin when forwarded headers are absent", () => {
  const previousNextOrigin = process.env.NEXT_PUBLIC_APP_URL;
  delete process.env.NEXT_PUBLIC_APP_URL;

  try {
    assert.equal(getPublicOrigin("http://app.example.com"), "https://app.example.com");
  } finally {
    if (previousNextOrigin === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = previousNextOrigin;
  }
});

test("getPublicOrigin: upgrades configured non-local HTTP origin", () => {
  const previousNextOrigin = process.env.NEXT_PUBLIC_APP_URL;
  process.env.NEXT_PUBLIC_APP_URL = "http://app.example.com";

  try {
    assert.equal(getPublicOrigin("http://internal:3000"), "https://app.example.com");
  } finally {
    if (previousNextOrigin === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = previousNextOrigin;
  }
});

test("getPublicOrigin: reads changed runtime URL and rewrites auth to that origin", () => {
  const previousNextOrigin = process.env.NEXT_PUBLIC_APP_URL;

  try {
    process.env.NEXT_PUBLIC_APP_URL = "http://127.0.0.1:3000";
    assert.equal(getPublicOrigin("http://internal:3000"), "http://127.0.0.1:3000");

    process.env.NEXT_PUBLIC_APP_URL = "https://app.vmgfashion.online";
    const origin = getPublicOrigin("http://internal:3000");
    assert.equal(origin, "https://app.vmgfashion.online");
    assert.equal(
      rewriteApiUrls('fetch("https://api-inkhub-v2.grabink.co/api/auth/me")', origin),
      'fetch("https://app.vmgfashion.online/api/inkhub-api/auth/me")',
    );
  } finally {
    if (previousNextOrigin === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = previousNextOrigin;
  }
});

test("isTextContent: returns true for text types", () => {
  assert.equal(isTextContent("text/html; charset=utf-8"), true);
  assert.equal(isTextContent("text/javascript"), true);
  assert.equal(isTextContent("application/javascript"), true);
  assert.equal(isTextContent("text/css"), true);
});

test("isTextContent: returns false for binary types", () => {
  assert.equal(isTextContent("image/png"), false);
  assert.equal(isTextContent("font/woff2"), false);
  assert.equal(isTextContent("application/octet-stream"), false);
});

test("rewriteApiUrls: replaces all occurrences", () => {
  const input =
    'fetch("https://api-inkhub-v2.grabink.co/api/orders"); fetch("https://api-inkhub-v2.grabink.co/api/auth")';
  const result = rewriteApiUrls(input, "https://app.example.com");
  assert.ok(!result.includes("api-inkhub-v2.grabink.co"));
  assert.equal(result.match(/app\.example\.com\/api\/inkhub-api/g)?.length, 2);
  assert.ok(result.includes('"https://app.example.com/api/inkhub-api/orders"'));
  assert.ok(result.includes('"https://app.example.com/api/inkhub-api/auth"'));
  assert.ok(!result.includes("/api/inkhub-api/api/"));
});

test("rewriteApiUrls: leaves unrelated URLs unchanged", () => {
  const input = 'fetch("https://fonts.googleapis.com/css")';
  const result = rewriteApiUrls(input, "https://app.example.com");
  assert.equal(result, input);
});

test("injectTokenScript: injects before </head>", () => {
  const html = "<html><head><title>App</title></head><body></body></html>";
  const result = injectTokenScript(html, "tok123", "1");
  assert.ok(result.includes("localStorage.setItem('token','tok123')"));
  assert.ok(result.includes("localStorage.setItem('organizationId','1')"));
  assert.ok(result.includes("history.replaceState({},'','/')"));
  assert.ok(!result.includes("history.replaceState({},'','/orders')"));
  assert.ok(result.indexOf("<script>") < result.indexOf("</head>"));
});

test("injectTokenScript: no-op when </head> absent", () => {
  const html = "<html><body>no head</body></html>";
  const result = injectTokenScript(html, "tok", "1");
  assert.equal(result, html);
});

test("injectTokenScript: escapes single quotes and closing script tags", () => {
  const html = "<html><head></head><body></body></html>";
  const result = injectTokenScript(html, "tok'1</script>", "org'2");
  assert.ok(result.includes("localStorage.setItem('token','tok\\'1<\\/script>')"));
  assert.ok(result.includes("localStorage.setItem('organizationId','org\\'2')"));
});

test("rewriteAbsolutePaths: rewrites src and href with double-quote", () => {
  const html = '<script src="/assets/app.js"></script><link href="/assets/app.css">';
  const result = rewriteAbsolutePaths(html, "/api/inkhub-proxy");
  assert.ok(result.includes('src="/api/inkhub-proxy/assets/app.js"'));
  assert.ok(result.includes('href="/api/inkhub-proxy/assets/app.css"'));
});

test("rewriteAbsolutePaths: rewrites src and href with single-quote", () => {
  const html = "<script src='/assets/app.js'></script>";
  const result = rewriteAbsolutePaths(html, "/api/inkhub-proxy");
  assert.ok(result.includes("src='/api/inkhub-proxy/assets/app.js'"));
});

test("rewriteAbsolutePaths: does not rewrite protocol-relative URLs", () => {
  const html = '<script src="//cdn.example.com/lib.js"></script>';
  const result = rewriteAbsolutePaths(html, "/api/inkhub-proxy");
  assert.equal(result, html);
});

test("rewriteAbsolutePaths: does not rewrite full https URLs", () => {
  const html = '<script src="https://cdn.example.com/lib.js"></script>';
  const result = rewriteAbsolutePaths(html, "/api/inkhub-proxy");
  assert.equal(result, html);
});

test("rewriteRootAssets: rewrites root-relative asset paths in JS double-quotes", () => {
  const js = 'const logo = "/shopify-logo.ico"; const img = "/brand.png";';
  const result = rewriteRootAssets(js, "/api/inkhub-proxy");
  assert.ok(result.includes('"/api/inkhub-proxy/shopify-logo.ico"'));
  assert.ok(result.includes('"/api/inkhub-proxy/brand.png"'));
});

test("rewriteRootAssets: rewrites root-relative asset paths in JS single-quotes", () => {
  const js = "const logo = '/shopify-logo.ico';";
  const result = rewriteRootAssets(js, "/api/inkhub-proxy");
  assert.ok(result.includes("'/api/inkhub-proxy/shopify-logo.ico'"));
});

test("rewriteRootAssets: does not rewrite already-proxied paths", () => {
  const js = 'const logo = "/api/inkhub-proxy/shopify-logo.ico";';
  const result = rewriteRootAssets(js, "/api/inkhub-proxy");
  assert.equal(result, js);
});

test("rewriteRootAssets: does not rewrite non-asset paths", () => {
  const js = 'router.push("/orders"); router.push("/login");';
  const result = rewriteRootAssets(js, "/api/inkhub-proxy");
  assert.equal(result, js);
});

test("rewriteRootAssets: handles query strings", () => {
  const js = 'const url = "/favicon.ico?v=2";';
  const result = rewriteRootAssets(js, "/api/inkhub-proxy");
  assert.ok(result.includes('"/api/inkhub-proxy/favicon.ico?v=2"'));
});

test("rewriteRootAssets: rewrites svg, webp, woff2 extensions", () => {
  const js = '"/icon.svg" "/hero.webp" "/font.woff2"';
  const result = rewriteRootAssets(js, "/api/inkhub-proxy");
  assert.ok(result.includes('"/api/inkhub-proxy/icon.svg"'));
  assert.ok(result.includes('"/api/inkhub-proxy/hero.webp"'));
  assert.ok(result.includes('"/api/inkhub-proxy/font.woff2"'));
});
