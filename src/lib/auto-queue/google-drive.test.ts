import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeContentDispositionFilename,
  extractGoogleDriveRefs,
  isDarkVariantFileName,
  parseEmbeddedFolderHtml,
} from "./google-drive";

test("extractGoogleDriveRefs finds unique folder and file links from Trello text & URLs", () => {
  const refs = extractGoogleDriveRefs([
    "Link drive final: https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz?usp=sharing",
    "Backup file https://drive.google.com/file/d/2XyZ_1234567890abcDEF/view?usp=drive_link",
    "Duplicate folder https://drive.google.com/drive/u/0/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz",
    "Open link https://drive.google.com/open?id=3MnOpQrStUvWxYz12345",
  ]);

  assert.equal(refs.length, 3);
  assert.deepEqual(
    refs.map((r) => ({ kind: r.kind, id: r.id })),
    [
      { kind: "folder", id: "1AbCdEfGhIjKlMnOpQrStUvWxYz" },
      { kind: "file", id: "2XyZ_1234567890abcDEF" },
      { kind: "file", id: "3MnOpQrStUvWxYz12345" },
    ],
  );
});

test("parseEmbeddedFolderHtml extracts PNG file IDs and decoded filenames", () => {
  const sampleHtml = `
    <div class="flip-entry" id="entry-1FileIdAlphaBeta123">
      <div class="flip-entry-info"><div class="flip-entry-title">Quilting Dragon Crew_ver sang.png</div></div>
    </div>
    <div class="flip-entry" id="entry-2FileIdGammaDelta456">
      <div class="flip-entry-info"><div class="flip-entry-title">Quilting Dragon Crew_ver toi &amp; final.png</div></div>
    </div>
  `;

  const files = parseEmbeddedFolderHtml(sampleHtml);
  assert.deepEqual(files, [
    { id: "1FileIdAlphaBeta123", name: "Quilting Dragon Crew_ver sang.png" },
    { id: "2FileIdGammaDelta456", name: "Quilting Dragon Crew_ver toi & final.png" },
  ]);
});

test("decodeContentDispositionFilename preserves UTF-8 fallback over Google Drive Latin-1 mojibake", () => {
  const mojibake = Buffer.from("ver tối - HP1216F - wait for me.png", "utf8").toString("latin1");
  const disp = `attachment; filename="${mojibake}"`;

  const withFolderName = decodeContentDispositionFilename(
    disp,
    "ver tối - HP1216F - wait for me.png",
    "1t8X7T-FZilJwV8MN6lldwi6_34sHmYgk",
  );
  assert.equal(withFolderName, "ver tối - HP1216F - wait for me.png");
  assert.equal(isDarkVariantFileName(withFolderName), true);

  const withSyntheticFallback = decodeContentDispositionFilename(
    disp,
    "1t8X7T-FZilJwV8MN6lldwi6_34sHmYgk.png",
    "1t8X7T-FZilJwV8MN6lldwi6_34sHmYgk",
  );
  assert.equal(withSyntheticFallback, "ver tối - HP1216F - wait for me.png");
  assert.equal(isDarkVariantFileName(withSyntheticFallback), true);
});
