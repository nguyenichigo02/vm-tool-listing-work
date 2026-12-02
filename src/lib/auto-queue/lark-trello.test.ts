import assert from "node:assert/strict";
import test from "node:test";
import {
  extractLarkText,
  parseExcludedColorsFromNote,
  parseTrelloShortLink,
} from "./lark-trello";

test("extractLarkText handles plain strings, rich links, and arrays", () => {
  assert.equal(extractLarkText("Cần list"), "Cần list");
  assert.equal(extractLarkText({ text: "Trello", link: "https://trello.com/c/AbC123" }), "https://trello.com/c/AbC123");
  assert.equal(extractLarkText([{ text: "Quilt" }, { text: "Holiday" }]), "Quilt, Holiday");
});

test("parseTrelloShortLink extracts card shortLink from Trello URLs", () => {
  assert.equal(parseTrelloShortLink("https://trello.com/c/Msi9xK2a/42-left-be-here"), "Msi9xK2a");
  assert.equal(parseTrelloShortLink("https://example.com/other"), null);
});

test("parseExcludedColorsFromNote parses no Black / no Navy instructions", () => {
  assert.deepEqual(parseExcludedColorsFromNote("no Black"), ["black"]);
  assert.deepEqual(parseExcludedColorsFromNote("AI_GEN, no Black, no Heather Navy"), [
    "black",
    "heather navy",
  ]);
  assert.deepEqual(parseExcludedColorsFromNote("Standard tee"), []);
});
