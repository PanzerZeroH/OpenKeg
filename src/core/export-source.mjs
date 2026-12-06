import { authorizeExport } from "../shared/exports.mjs";
import { canonicalJson } from "../shared/validation.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { AssetService, imageHash } from "./assets.mjs";
import { encodeCardFile } from "./card-file.mjs";

/** Construct exactly one bounded, immutable portable payload after admission by ResourceSender.
 * The closure rechecks current authority before every fragment and final completion ACK.
 * @param {object} authority GM owner. @param {object} files Managed originals. @param {object} session Authenticated PL. @param {object} input Explicit selection. */
export function exportSource(authority, files, session, input) {
  /** Every revalidation uses current recipient visibility, including navigation and fog. */
  const revalidate = () => {
    requireCondition(session.role === "pl", "FORBIDDEN");
    authorizeExport(authority.metadata(session), input);
  };
  revalidate();
  const assets = new AssetService(files); // Read current managed originals; game thumbnails never satisfy explicit saving.
  let bytes; // One admitted export buffer; sender owns wiping on every success/failure/cancel.
  if (["card", "template"].includes(input.kind)) {
    const card = authority.cards.get(input.id, session); // Read permission alone is sufficient.
    const template = authority.cards.plan(card).template; // Fixed snapshot remains usable when its original JSON disappeared.
    if (input.kind === "template") bytes = Buffer.from(canonicalJson(template));
    else {
      const record = card.base.tokenImage ? assets.record(card.base.tokenImage) : null; // Required image is all-or-nothing.
      const original = record ? assets.read(record, "original") : null; // No virtual broken image is ever exported.
      try {
        bytes = encodeCardFile(
          template,
          card,
          record ? { bytes: original, format: record.original.format } : null,
        );
      } finally {
        original?.fill(0);
      }
    }
  } else {
    const scene = authority.state.scenes.find((entry) => entry.sceneId === input.sceneId); // entry is the current authorized scene.
    const assetId =
      input.kind === "map"
        ? scene.maps.find((entry) => entry.mapId === input.id).assetId
        : input.kind === "object"
          ? scene.objects.find((entry) => entry.objectId === input.id).assetId
          : authority.state.cards.find(
              (entry) =>
                entry.cardId === scene.tokens.find((token) => token.tokenId === input.id).cardId,
            ).base.tokenImage; // entry/token resolve visible placements without disclosing private card content.
    const record = assets.record(assetId); // ID came from trusted committed placement only.
    requireCondition(
      record.category ===
        { map: "Maps", character: "CharacterImages", object: "ObjectImages" }[input.kind],
      "FORBIDDEN",
    );
    bytes = assets.read(record, "original");
  }
  return {
    descriptor: {
      id: input.id,
      type: "saved",
      hash: imageHash(bytes),
      bytes: bytes.length,
      version: input.revision,
    },
    name: "",
    revalidate,
    read: () => bytes,
    release: () => bytes.fill(0),
    eager: true,
  };
}
