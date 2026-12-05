import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTshirtTitle,
  extractLarkText,
  isDarkVariantFileName,
  isNonTshirtCollection,
  parseExcludedColorsFromNote,
  parseTrelloShortLink,
} from "./lark-trello";

test("isNonTshirtCollection skips all over blouse and tote collections", () => {
  assert.equal(isNonTshirtCollection("all over blouse"), true);
  assert.equal(isNonTshirtCollection("Tote"), true);
  assert.equal(isNonTshirtCollection("Sewing life Tees"), false);
  assert.equal(isNonTshirtCollection(null), false);
});

test("buildTshirtTitle appends T-shirt once", () => {
  assert.equal(buildTshirtTitle("Santa's Fabric Stash"), "Santa's Fabric Stash T-shirt");
  assert.equal(buildTshirtTitle("Maker of Memories T-shirt"), "Maker of Memories T-shirt");
});

test("isDarkVariantFileName detects ver_toi / dark files", () => {
  assert.equal(isDarkVariantFileName("Knitter_&_Maker_ver_toi.png"), true);
  assert.equal(isDarkVariantFileName("Santa's Fabric Stash.png"), false);
});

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
