import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTshirtTitle,
  deriveStoreInitials,
  extractLarkText,
  isDarkVariantFileName,
  isNonTshirtCollection,
  matchLarkTableForStore,
  parseExcludedColorsFromNote,
  parseLarkPendingRow,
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

test("isDarkVariantFileName detects ver_toi / ver tối / dark files", () => {
  assert.equal(isDarkVariantFileName("Knitter_&_Maker_ver_toi.png"), true);
  assert.equal(isDarkVariantFileName("ver tối - HP1212A - Be kind.png"), true);
  assert.equal(isDarkVariantFileName("ver to\u0302\u0301i - HP1212A - Be kind.png"), true);
  assert.equal(isDarkVariantFileName("HP1216F_toi.png"), true);
  assert.equal(isDarkVariantFileName("HP1216F_dark.png"), true);
  assert.equal(isDarkVariantFileName("HP1216F (ver tối).png"), true);
  assert.equal(isDarkVariantFileName("ver sang - HP1212A - Be kind.png"), false);
  assert.equal(isDarkVariantFileName("toilet_humor.png"), false);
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

test("parseLarkPendingRow supports per-store Listing table schema (NLL Listing)", () => {
  const row = parseLarkPendingRow(
    "recNll1",
    {
      Idea: "NLL260",
      "Link Design": { text: "https://trello.com/c/5nV123", link: "https://trello.com/c/5nV123" },
      "Store Title Name": "Christmas Cats",
      NOTE: "no Black",
      Collection: ["New Arrivals", "christmas"],
      "Listing Status": "Cần list",
    },
    { requireDesignStatus: false },
  );
  assert.ok(row);
  assert.equal(row.ideaTitle, "Christmas Cats");
  assert.equal(row.storeTitleNote, null);
  assert.equal(row.note, "no Black");
  assert.equal(row.linkDesign, "https://trello.com/c/5nV123");
});

test("parseLarkPendingRow still enforces Design Status = Done on legacy Tracking tables", () => {
  const doneRow = parseLarkPendingRow(
    "recLeg1",
    {
      "Idea Title": "Vintage Quilt",
      "Design Status": "Done",
      "Listing Status": "Cần list",
      "Link Design": "https://trello.com/c/AbC123",
      Note: "AI_GEN",
      "Store title name": "no Navy",
    },
    { requireDesignStatus: true },
  );
  assert.ok(doneRow);
  assert.equal(doneRow.ideaTitle, "Vintage Quilt");
  assert.equal(doneRow.storeTitleNote, "no Navy");

  const pendingDesignRow = parseLarkPendingRow(
    "recLeg2",
    {
      "Idea Title": "Unfinished Design",
      "Design Status": "In Progress",
      "Listing Status": "Cần list",
      "Link Design": "https://trello.com/c/AbC124",
    },
    { requireDesignStatus: true },
  );
  assert.equal(pendingDesignRow, null);
});

test("deriveStoreInitials and matchLarkTableForStore map all stores to their Listing tables", () => {
  assert.equal(deriveStoreInitials("GardenisTee"), "GT");
  assert.equal(deriveStoreInitials("BirderyTees"), "BT");
  assert.equal(deriveStoreInitials("ThreadsMuse"), "TM");
  assert.equal(deriveStoreInitials("YarnMerch"), "YM");
  assert.equal(deriveStoreInitials("MindCloth"), "MC");
  assert.equal(deriveStoreInitials("The Lucky Lounge"), "TLL");
  assert.equal(deriveStoreInitials("Nine Lives Left"), "NLL");

  const tables = [
    { tableId: "tblGT", name: "GT Listing", revision: 1 },
    { tableId: "tblGTTrack", name: "Tracking GT", revision: 1 },
    { tableId: "tblBT", name: "BT Listing", revision: 1 },
    { tableId: "tblTM", name: "TM Listing", revision: 1 },
    { tableId: "tblYM", name: "YM Listing", revision: 1 },
    { tableId: "tblMC", name: "MC Listing", revision: 1 },
    { tableId: "tblTLL", name: "TLL Listing", revision: 1 },
    { tableId: "tblNLL", name: "NLL Listing", revision: 1 },
  ];

  assert.equal(matchLarkTableForStore("GardenisTee", tables)?.tableId, "tblGT");
  assert.equal(matchLarkTableForStore("BirderyTees", tables)?.tableId, "tblBT");
  assert.equal(matchLarkTableForStore("ThreadsMuse", tables)?.tableId, "tblTM");
  assert.equal(matchLarkTableForStore("YarnMerch", tables)?.tableId, "tblYM");
  assert.equal(matchLarkTableForStore("MindCloth", tables)?.tableId, "tblMC");
  assert.equal(matchLarkTableForStore("The Lucky Lounge", tables)?.tableId, "tblTLL");
  assert.equal(matchLarkTableForStore("Nine Lives Left", tables)?.tableId, "tblNLL");
  assert.equal(matchLarkTableForStore("Hooktasy", tables), null);
  assert.equal(matchLarkTableForStore("tuyen", tables), null);
});

test("parseLarkPendingRow detects Track AI Des column and other AI columns (select/checkbox)", () => {
  const trackAiDesRow = parseLarkPendingRow("recTllAi1", {
    Idea: "Weekend Mahjong Cat",
    "Store Title Name": "Weekend Mahjong Cat T-shirt",
    "Listing Status": "Cần list",
    "Link Design": "https://drive.google.com/drive/folders/1cKXzZY5TD2dXYRh_hbao2AsbmLEsGACu",
    "Track AI Des": "AI",
  });
  assert.ok(trackAiDesRow);
  assert.equal(trackAiDesRow.isAiDesign, true);
  assert.equal(trackAiDesRow.designFlowTag, "AI");
  assert.equal(trackAiDesRow.hasExplicitTitle, true);

  const trackAiDesEmptyRow = parseLarkPendingRow("recTllStd1", {
    Idea: "Old Fashioneds",
    "Store Title Name": "Old Fashioneds T-shirt",
    "Listing Status": "Cần list",
    "Link Design": "https://drive.google.com/drive/folders/1cKXzZY5TD2dXYRh_hbao2AsbmLEsGACu",
    "Track AI Des": "",
  });
  assert.ok(trackAiDesEmptyRow);
  assert.equal(trackAiDesEmptyRow.isAiDesign, false);

  const aiSelectRow = parseLarkPendingRow("recAi1", {
    "Listing Status": "Cần list",
    "Link Design": "https://drive.google.com/drive/folders/1cKXzZY5TD2dXYRh_hbao2AsbmLEsGACu",
    "Loại Design": "Mẫu AI",
  });
  assert.ok(aiSelectRow);
  assert.equal(aiSelectRow.isAiDesign, true);
  assert.equal(aiSelectRow.designFlowTag, "Mẫu AI");
  assert.equal(aiSelectRow.hasExplicitTitle, false);

  const aiCheckboxRow = parseLarkPendingRow("recAi2", {
    "Store Title Name": "Mahj Talk",
    "Listing Status": "Cần list",
    "Link Design": "https://trello.com/c/abc12345",
    "Mẫu AI": true,
  });
  assert.ok(aiCheckboxRow);
  assert.equal(aiCheckboxRow.isAiDesign, true);
  assert.equal(aiCheckboxRow.hasExplicitTitle, true);

  const stdRow = parseLarkPendingRow("recStd1", {
    "Store Title Name": "Cat Walk",
    "Listing Status": "Cần list",
    "Link Design": "https://trello.com/c/abc12346",
    "Loại Design": "Standard",
  });
  assert.ok(stdRow);
  assert.equal(stdRow.isAiDesign, false);
});
