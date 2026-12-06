import { MUSIC } from "../shared/music.mjs";
import { SaveStore, Saves } from "./saves.mjs";
import { Loads } from "./loads.mjs";
import { Backups } from "./backups.mjs";
import { SavedItems } from "./saved-items.mjs";
import { exportSource } from "./export-source.mjs";
import { pipeline } from "node:stream/promises";
import { MusicAssets } from "./music-assets.mjs";
import http from "node:http";
import { validatePlayerIcon } from "./status-icons.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  ManagedFiles,
  DEFAULT_SETTINGS,
  validateDicePopupPosition,
  validateSettings,
  SafeLog,
} from "./files.mjs";
import { ObjectLibrary } from "./object-library.mjs";
import { objectResource, validatePlayerObject } from "./object-images.mjs";
import { tokenResource, validatePlayerToken } from "./token-images.mjs";
import { tokenMapConflicts } from "../shared/tokens.mjs";
import { objectMapConflicts } from "../shared/scene-objects.mjs";
import { sceneDeletionImpact } from "./scene-directory.mjs";
import { ENGINE } from "../shared/limits.mjs";
import { DomainError, requireCondition, publicError } from "../shared/errors.mjs";
import { exactObject, parseJson } from "../shared/validation.mjs";
import { Translator } from "../shared/i18n.mjs";
import { escapeHtml } from "./html.mjs";
import { RoomManager } from "./rooms.mjs";
import { ROOM } from "../shared/room-protocol.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { sceneImage, sceneResource, validatePlayerImage } from "./scene-images.mjs";
import { MapEditorService } from "./map-editor.mjs";
import { sceneConfiguration, prepareScene } from "./scene-loading.mjs";
import { TemplateLibrary } from "./template-library.mjs";
import { CardService } from "./card-service.mjs";
import { CardContent, validateCardScenes } from "./card-content.mjs";
import { imageHash, AssetService } from "./assets.mjs";

/** @param {string} sourceRoot Source assets root. */
export function loadCatalog(sourceRoot) {
  const catalog = parseJson(
    fs.readFileSync(path.join(sourceRoot, "catalog.json")),
    ENGINE.languageBytes,
  ); // One editable total table.
  requireCondition(catalog && !Array.isArray(catalog) && typeof catalog === "object");
  // translations is a language-column map for one ID; text is a translation value.
  for (const translations of Object.values(catalog)) {
    requireCondition(
      translations && typeof translations === "object" && !Array.isArray(translations),
    );
    for (const text of Object.values(translations)) requireCondition(typeof text === "string");
  }
  return catalog;
}

/** @param {string} actual Supplied secret. @param {string} expected Process-generated secret. */
function secretMatches(actual, expected) {
  return (
    typeof actual === "string" &&
    Buffer.byteLength(actual) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}

/** @param {http.IncomingMessage} request Bounded HTTP body stream. @param {number} maximum Exact route byte ceiling. */
async function bodyJson(request, maximum = ENGINE.settingsBytes) {
  requireCondition(request.headers["content-type"] === "application/json");
  const chunks = []; // Bounded request buffers; discarded after parsing.
  let total = 0; // Actual bytes, independent of claimed Content-Length.
  // chunk is a received byte segment.
  for await (const chunk of request) {
    total += chunk.length;
    requireCondition(total <= maximum, "CAPACITY");
    chunks.push(chunk);
  }
  return parseJson(Buffer.concat(chunks), maximum);
}

/** Start a local-only core; the future room transport must use a separate listener.
 * @param {object} options Trusted launcher settings: releaseRoot, sourceRoot, port.
 */
export async function startCore(options) {
  const files = new ManagedFiles(options.releaseRoot); // Core owns managed disk capabilities.
  let settings = validateSettings(files.readJson("Settings/personal.json", DEFAULT_SETTINGS)); // Last persisted preferences.
  /** @param {object} next Complete candidate from the latest validated local preferences. */
  function commitSettings(next) {
    files.writeAtomic("Settings/personal.json", Buffer.from(JSON.stringify(next)), (bytes) =>
      validateSettings(parseJson(bytes, ENGINE.settingsBytes)),
    ); // bytes is the bounded stage. In-memory settings change only after the atomic commit.
    settings = next;
  }
  let catalog = loadCatalog(options.sourceRoot); // Reload swaps only after complete validation.
  const token = randomBytes(ENGINE.tokenBytes).toString("hex"); // Launcher-only bootstrap capability.
  const session = randomBytes(ENGINE.tokenBytes).toString("hex"); // HttpOnly in-memory browser session.
  const log = new SafeLog(); // No request bodies, URLs or tokens recorded.
  const rooms = new RoomManager({
    ...options.roomOptions,
    copySuffix: () => new Translator(catalog, settings.language).text("card.copySuffix"),
    resourceProvider: (authority, member, input) => sceneResource(authority, files, member, input),
  }); // authority/member/input bind only GM-managed files to the authenticated transport.
  const musicAssets = new MusicAssets(files); // Local managed music index; PL never receives the full library.
  rooms.options.musicAssets = musicAssets;
  const saves = new Saves(rooms, new SaveStore(files), () => settings); // Core lifetime owns the only local save queue and autosave timer.
  rooms.saves = saves;
  const loads = new Loads(saves); // Validated confirmation and recovery share Saves' sole file-job mutex.
  const mapEditor = new MapEditorService(rooms, files); // Local GM drafts and image workers share core shutdown ownership.
  const backups = new Backups(saves, () => mapEditor.assets); // Recover interrupted imports before any room opens; share the current registry lock.
  const objects = new ObjectLibrary(rooms, mapEditor); // GM-only materials; same serialized asset registry as maps/cards.
  rooms.options.objectAssets = () => mapEditor.assets;
  const templates = new TemplateLibrary(files); // Local originals only; no room listener or PL capability is created.
  const content = new CardContent(files, () => mapEditor.assets); // One shared registry across card and map operations.
  const savedItems = new SavedItems(rooms, files, () => mapEditor.assets, content); // Sole explicit PL writer; never used by normal game image delivery.
  rooms.options.exportProvider = (authority, member, input) =>
    exportSource(authority, files, member, input); // authority/member/input are authenticated GM-side capabilities and ID-only selection.
  rooms.options.cardContent = content;
  rooms.options.iconAssets = () => {
    mapEditor.assets = new AssetService(files); // New-room capture refreshes the current sidecar, including other trusted offline imports; never commit an old registry snapshot.
    return mapEditor.assets;
  };
  rooms.options.loadIconAssets = () => mapEditor.assets; // Online preparation reuses the current registry/mutex; it must not replace a service that owns an in-flight map/card import.
  rooms.options.validateTokenChange = (state) => mapEditor.assets.validateWorldBudgets(state); // state includes every hidden token; admission occurs before commit.
  mapEditor.validators.push((scene, maps) => [
    ...tokenMapConflicts(scene, maps, rooms.host.authority.state.cards),
    ...objectMapConflicts(scene, maps),
  ]); // scene/maps use the same atomic apply transaction for both entity types.
  rooms.options.resourceProvider = (authority, member, input) =>
    Object.hasOwn(input, "objectId")
      ? objectResource(authority, files, member, input)
      : Object.hasOwn(input, "tokenId")
        ? tokenResource(authority, files, member, input)
        : input.type === "token"
          ? content.resource(rooms.host, member, input)
          : sceneResource(authority, files, member, input); // authority/member/input bind game images to the authenticated recipient only.
  rooms.options.validateCardChange = (previous, next, state, records) => {
    // previous/next/state are trusted candidates; optional records include a not-yet-committed image.
    options.roomOptions?.validateCardChange?.(previous, next, state);
    validateCardScenes(mapEditor.assets, next, state, records);
  };
  const cards = new CardService(rooms, templates, content); // Room-only originals access is distinct from offline editing APIs.
  let origin = ""; // Set from actual bound loopback port before accepting browser work.
  let stopping = false; // Makes shutdown idempotent.
  const routes = new Map([
    ["/exports.mjs", ["shared/exports.mjs", "text/javascript; charset=utf-8"]],
    ["/save-work.mjs", ["shared/save-work.mjs", "text/javascript; charset=utf-8"]],
    ["/cards.mjs", ["shared/cards.mjs", "text/javascript; charset=utf-8"]], // Shared portable size constants are imported by the browser's resource-policy module.
    ["/exports-ui.mjs", ["ui/exports-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/music.mjs", ["shared/music.mjs", "text/javascript; charset=utf-8"]],
    ["/save-policy.mjs", ["shared/save-policy.mjs", "text/javascript; charset=utf-8"]],
    ["/saves-ui.mjs", ["ui/saves-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/backups-ui.mjs", ["ui/backups-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/music-ui.mjs", ["ui/music-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/music-player.mjs", ["ui/music-player.mjs", "text/javascript; charset=utf-8"]],
    ["/music-worklet.mjs", ["ui/music-worklet.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-tools.mjs", ["shared/scene-tools.mjs", "text/javascript; charset=utf-8"]],
    ["/fog.mjs", ["shared/fog.mjs", "text/javascript; charset=utf-8"]],
    ["/fog-ui.mjs", ["ui/fog-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-tools-ui.mjs", ["ui/scene-tools-ui.mjs", "text/javascript; charset=utf-8"]],
    [
      "/personal-settings-ui.mjs",
      ["ui/personal-settings-ui.mjs", "text/javascript; charset=utf-8"],
    ],
    ["/", ["ui/index.html", "text/html; charset=utf-8"]],
    ["/catalog.json", ["catalog.json", "application/json; charset=utf-8"]],
    ["/app.mjs", ["ui/app.mjs", "text/javascript; charset=utf-8"]],
    ["/security-ui.mjs", ["ui/security-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/security-policy.mjs", ["shared/security-policy.mjs", "text/javascript; charset=utf-8"]],
    ["/cards-ui.mjs", ["ui/cards-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/card-window.mjs", ["ui/card-window.mjs", "text/javascript; charset=utf-8"]],
    ["/card-view-state.mjs", ["ui/card-view-state.mjs", "text/javascript; charset=utf-8"]],
    ["/card-content-ui.mjs", ["ui/card-content-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/template-editor-ui.mjs", ["ui/template-editor-ui.mjs", "text/javascript; charset=utf-8"]],
    [
      "/template-editor-fields.mjs",
      ["ui/template-editor-fields.mjs", "text/javascript; charset=utf-8"],
    ],
    [
      "/template-editor-preview.mjs",
      ["ui/template-editor-preview.mjs", "text/javascript; charset=utf-8"],
    ],
    ["/template-editing.mjs", ["shared/template-editing.mjs", "text/javascript; charset=utf-8"]],
    ["/templates.mjs", ["shared/templates.mjs", "text/javascript; charset=utf-8"]],
    ["/formula.mjs", ["shared/formula.mjs", "text/javascript; charset=utf-8"]],
    ["/components.mjs", ["ui/components.mjs", "text/javascript; charset=utf-8"]],
    ["/room-ui.mjs", ["ui/room-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/network-guide.mjs", ["ui/network-guide.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-ui.mjs", ["ui/scene-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/map-editor-ui.mjs", ["ui/map-editor-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/map-editor-canvas.mjs", ["ui/map-editor-canvas.mjs", "text/javascript; charset=utf-8"]],
    ["/map-editing.mjs", ["shared/map-editing.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-session.mjs", ["ui/scene-session.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-loading.mjs", ["shared/scene-loading.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-load.mjs", ["ui/scene-load.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-camera.mjs", ["shared/scene-camera.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-input.mjs", ["ui/scene-input.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-renderer.mjs", ["ui/scene-renderer.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-viewport.mjs", ["ui/scene-viewport.mjs", "text/javascript; charset=utf-8"]],
    ["/token-health.mjs", ["shared/token-health.mjs", "text/javascript; charset=utf-8"]],
    ["/token-overlay.mjs", ["shared/token-overlay.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-draw-order.mjs", ["shared/scene-draw-order.mjs", "text/javascript; charset=utf-8"]],
    ["/token-health-ui.mjs", ["ui/token-health-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-objects.mjs", ["shared/scene-objects.mjs", "text/javascript; charset=utf-8"]],
    ["/object-renderer.mjs", ["ui/object-renderer.mjs", "text/javascript; charset=utf-8"]],
    ["/object-controls.mjs", ["ui/object-controls.mjs", "text/javascript; charset=utf-8"]],
    ["/object-gesture.mjs", ["ui/object-gesture.mjs", "text/javascript; charset=utf-8"]],
    ["/object-operation-ui.mjs", ["ui/object-operation-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/objects-ui.mjs", ["ui/objects-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/tokens.mjs", ["shared/tokens.mjs", "text/javascript; charset=utf-8"]],
    ["/token-renderer.mjs", ["ui/token-renderer.mjs", "text/javascript; charset=utf-8"]],
    ["/status-icons-ui.mjs", ["ui/status-icons-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/status-icons.mjs", ["shared/status-icons.mjs", "text/javascript; charset=utf-8"]],
    ["/resource-policy.mjs", ["shared/resource-policy.mjs", "text/javascript; charset=utf-8"]],
    ["/token-ui.mjs", ["ui/token-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/token-gesture.mjs", ["ui/token-gesture.mjs", "text/javascript; charset=utf-8"]],
    ["/token-operation.mjs", ["shared/token-operation.mjs", "text/javascript; charset=utf-8"]],
    ["/scene-geometry.mjs", ["shared/scene-geometry.mjs", "text/javascript; charset=utf-8"]],
    ["/chat-ui.mjs", ["ui/chat-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/chat.mjs", ["shared/chat.mjs", "text/javascript; charset=utf-8"]],
    ["/dice-ui.mjs", ["ui/dice-ui.mjs", "text/javascript; charset=utf-8"]],
    ["/dice.mjs", ["shared/dice.mjs", "text/javascript; charset=utf-8"]],
    ["/dice-visuals.mjs", ["shared/dice-visuals.mjs", "text/javascript; charset=utf-8"]],
    ["/dice-animation.mjs", ["ui/dice-animation.mjs", "text/javascript; charset=utf-8"]],
    ["/dice-renderer.mjs", ["ui/dice-renderer.mjs", "text/javascript; charset=utf-8"]],
    ["/limits.mjs", ["shared/limits.mjs", "text/javascript; charset=utf-8"]],
    ["/errors.mjs", ["shared/errors.mjs", "text/javascript; charset=utf-8"]],
    ["/png-validation.mjs", ["shared/png-validation.mjs", "text/javascript; charset=utf-8"]],
    ["/validation.mjs", ["shared/validation.mjs", "text/javascript; charset=utf-8"]],
    ["/styles.css", ["ui/styles.css", "text/css; charset=utf-8"]],
    ["/compact.css", ["ui/compact.css", "text/css; charset=utf-8"]],
    ["/i18n.mjs", ["shared/i18n.mjs", "text/javascript; charset=utf-8"]],
  ]); // Static allow-list prevents serving source internals or UserData.

  /** @param {http.ServerResponse} response HTTP response. @param {number} status HTTP status.
   * @param {object} value Public JSON body.
   */
  function json(response, status, value) {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(value));
  }

  /** @param {http.IncomingMessage} request Incoming local request. @param {http.ServerResponse} response Response stream. */
  async function handle(request, response) {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    try {
      requireCondition(request.headers.host === new URL(origin).host, "AUTH");
      requireCondition(!request.headers.origin || request.headers.origin === origin, "AUTH");
      requireCondition(
        !request.headers["sec-fetch-site"] ||
          ["same-origin", "none"].includes(request.headers["sec-fetch-site"]),
        "AUTH",
      );
      const route = request.url; // Exact paths only; unknown/query paths rejected.
      if (request.method === "GET" && ["/three.module.js", "/three.core.js"].includes(route)) {
        const filename = route.slice(1); // Exact allow-list; cannot request arbitrary dependency files.
        const bundled = path.join(options.sourceRoot, "ui/vendor", filename); // Portable build contains its offline runtime here.
        const dependency = new URL(`../../node_modules/three/build/${filename}`, import.meta.url); // Development-only fallback to locked local dependency.
        response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
        response.end(fs.readFileSync(fs.existsSync(bundled) ? bundled : dependency));
        return;
      }
      if (request.method === "GET" && routes.has(route)) {
        const [relativePath, mime] = routes.get(route); // Trusted local asset path and MIME.
        const asset = fs.readFileSync(path.join(options.sourceRoot, relativePath)); // Original bytes for all static assets.
        response.writeHead(200, { "Content-Type": mime });
        if (route === "/") {
          // The initial tab title uses the same live catalog as the browser, including on bootstrap failure.
          const title = escapeHtml(new Translator(catalog, settings.language).text("app.title"));
          response.end(
            asset.toString("utf8").replace("<title></title>", () => `<title>${title}</title>`),
          );
        } else response.end(asset);
        return;
      }
      requireCondition(
        request.headers["x-trpg-request"] === "1" ||
          (request.method === "GET" &&
            /^\/api\/backups\/file\/[a-f0-9-]{36}\.trpgbackup$/.test(route)),
        "AUTH",
      ); // Native download navigation still requires same-origin metadata, cookie and GM below.
      if (request.method === "POST") requireCondition(request.headers.origin === origin, "AUTH");
      if (route === "/api/network/lease" || route === "/api/network/firewall-report") {
        requireCondition(rooms.network?.authenticates(request.headers["x-trpg-lease"]), "AUTH");
        if (route === "/api/network/lease" && request.method === "GET")
          json(response, 200, rooms.network.lease());
        else if (route === "/api/network/firewall-report" && request.method === "POST") {
          const body = await bodyJson(request); // Dedicated helper can report only a fixed state, never execute commands.
          exactObject(body, ["state"]);
          rooms.network.report(body.state);
          json(response, 200, { ready: true });
        } else throw new DomainError("NOT_FOUND");
        return;
      }
      if (route === "/api/bootstrap" && request.method === "POST") {
        const body = await bodyJson(request); // Only the launcher capability is accepted.
        exactObject(body, ["token"]);
        requireCondition(secretMatches(body.token, token), "AUTH");
        response.setHeader("Set-Cookie", `trpg=${session}; HttpOnly; SameSite=Strict; Path=/`);
        json(response, 200, { ready: true });
        return;
      }
      requireCondition(
        secretMatches(
          request.headers.cookie
            ?.split("; ")
            .find((cookie) => cookie.startsWith("trpg="))
            ?.slice("trpg=".length),
          session,
        ),
        "AUTH",
      ); // cookie is a single cookie pair.
      if (route?.startsWith("/api/backups/")) {
        backups.context(); // A local PL cookie never grants filesystem inventory, import or originals.
        if (route.startsWith("/api/backups/file/") && request.method === "GET") {
          const name = route.slice("/api/backups/file/".length); // Opaque handle admitted again by resolve.
          const filename = backups.resolve(name); // No arbitrary browser source/destination path.
          response.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": `attachment; filename="${name}"`,
            "Content-Length": fs.statSync(filename).size,
          });
          await pipeline(fs.createReadStream(filename), response); // Native download backpressure avoids multi-GiB JS blobs.
        } else if (route === "/api/backups/upload/chunk" && request.method === "POST") {
          json(
            response,
            200,
            await backups.uploadChunk(
              request.headers["x-backup-token"],
              Number(request.headers["x-backup-offset"]),
              request,
            ),
          );
        } else if (route === "/api/backups/upload/start" && request.method === "POST") {
          json(response, 200, backups.beginUpload(await bodyJson(request)));
        } else if (route === "/api/backups/upload/finish" && request.method === "POST") {
          const input = await bodyJson(request); // Fixed token intent, never a path.
          const pending = backups.finishUpload(input); // Validation remains cancellable after upload completes.
          const job = saves.active; // Capture this import's controller before awaiting its verified receipt.
          const abort = () => job?.controller.abort(); // Browser closure during decoding cannot publish a forgotten import.
          response.once("close", abort);
          try {
            json(response, 200, await pending);
          } finally {
            response.removeListener("close", abort);
          }
        } else if (route === "/api/backups/state" && request.method === "GET")
          json(response, 200, { ...backups.status, busy: Boolean(saves.active) });
        else if (request.method === "POST") {
          exactObject(await bodyJson(request), []);
          if (route === "/api/backups/export") {
            const pending = backups.export(); // Capture only this request's owned job before any await.
            const job = saves.active; // A response disconnect must never cancel a later unrelated save.
            const abort = () => job?.controller.abort(); // Browser/page closure releases unfinished export staging.
            response.once("close", abort);
            try {
              json(response, 200, await pending);
            } finally {
              response.removeListener("close", abort);
            }
          } else if (route === "/api/backups/cancel") {
            saves.cancel();
            json(response, 200, { cancelled: true });
          } else throw new DomainError("NOT_FOUND");
        } else throw new DomainError("NOT_FOUND");
      } else if (route?.startsWith("/api/saves/") && request.method === "POST") {
        requireCondition(rooms.phase === "hosting", "AUTH");
        const input = await bodyJson(request); // Small exact intents; never world bytes or arbitrary paths.
        if (route === "/api/saves/list") json(response, 200, saves.view(input));
        else if (route === "/api/saves/prepare") json(response, 200, await loads.prepare(input));
        else if (route === "/api/saves/commit") json(response, 200, await loads.commit(input));
        else if (route === "/api/saves/discard") json(response, 200, loads.discard(input));
        else if (route === "/api/saves/settings") {
          exactObject(input, ["autosave", "autosaveMinutes"]);
          const next = validateSettings({ ...settings, ...input }); // Merge only this component's local preferences.
          commitSettings(next);
          saves.configure();
          json(response, 200, { settings });
        } else if (route === "/api/saves/manual") {
          exactObject(input, []);
          json(response, 200, { saved: await saves.save() });
        } else if (route === "/api/saves/cancel") {
          exactObject(input, []);
          saves.cancel();
          json(response, 200, { cancelled: true });
        } else throw new DomainError("NOT_FOUND");
      } else if (route?.startsWith("/api/music/")) {
        if (rooms.phase === "joined") {
          requireCondition(
            [
              "/api/music/state",
              "/api/music/open",
              "/api/music/chunk",
              "/api/music/release",
            ].includes(route),
            "FORBIDDEN",
          );
          const receiver = rooms.client.music; // Same TLS room bridge; PL never accesses the GM filesystem.
          const controller = new AbortController(); // Cancels only this local demand request.
          const abort = () => controller.abort(); // Closing HTTP cancels its remote work and correlation slot.
          response.once("close", abort);
          try {
            if (route === "/api/music/state") {
              requireCondition(request.method === "GET");
              json(response, 200, {
                music: await receiver.request("state", {}, controller.signal),
              });
            } else {
              requireCondition(request.method === "POST");
              const input = await bodyJson(request); // Exact lease/identity, never a path or a seek target.
              if (route === "/api/music/open")
                json(response, 200, await receiver.open(input, controller.signal));
              else if (route === "/api/music/release") {
                receiver.release(input);
                json(response, 200, { released: true });
              } else {
                const chunk = await receiver.chunk(input, controller.signal); // Range/hash already verified at TLS receive boundary.
                response.writeHead(200, {
                  "Content-Type": "application/octet-stream",
                  "Content-Length": chunk.bytes.length,
                  "X-Music-Hash": chunk.hash,
                  "X-Music-Revision": chunk.revision,
                  "X-Music-Offset": chunk.offset,
                  "X-Music-Ended": String(chunk.ended),
                });
                response.end(chunk.bytes);
              }
            }
          } finally {
            response.removeListener("close", abort);
          }
        } else {
          requireCondition(rooms.phase === "hosting", "FORBIDDEN"); // Browser cannot choose its role; PL requests are rejected before file access.
          const playback = rooms.host.music; // Current room owns authority and native stream cleanup.
          if (route === "/api/music/state" && request.method === "GET")
            json(response, 200, { music: playback.view() });
          else {
            requireCondition(request.method === "POST", "INVALID");
            const input = await bodyJson(request); // Strict bounded JSON; no path/URL fields accepted.
            request.socket.setTimeout(MUSIC.validationMs); // Music validation can stream longer than an ordinary control request; abandonment still cancels it.
            const controller = new AbortController(); // Response cancellation owns current scan/preflight/read.
            const abort = () => controller.abort(); // Closed/abandoned request must release native work.
            response.once("close", abort);
            const owner = rooms.host; // Late completion cannot publish into another room.
            const work = owner.authority.beginWork(owner.gm); // Existing reset/disconnect cancellation capability.
            const signal = AbortSignal.any([controller.signal, work.signal]); // Both HTTP and room lifetime must remain valid.
            try {
              if (route === "/api/music/scan") {
                exactObject(input, []);
                const result = await musicAssets.scan(signal); // Atomic local index, no original mutation.
                signal.throwIfAborted();
                requireCondition(rooms.host === owner, "STALE");
                json(response, 200, result);
              } else if (route === "/api/music/control")
                json(response, 200, { music: await playback.control(owner.gm, input, signal) });
              else if (route === "/api/music/open")
                json(response, 200, await playback.open(owner.gm, input, signal));
              else if (route === "/api/music/chunk") {
                const chunk = await playback.chunk(owner.gm, input, signal); // Bounded PCM bytes plus identity/integrity headers.
                response.writeHead(200, {
                  "Content-Type": "application/octet-stream",
                  "Content-Length": chunk.bytes.length,
                  "X-Music-Hash": chunk.hash,
                  "X-Music-Revision": chunk.revision,
                  "X-Music-Offset": chunk.offset,
                  "X-Music-Ended": String(chunk.ended),
                });
                response.end(chunk.bytes);
              } else if (route === "/api/music/release") {
                playback.release(owner.gm, input);
                json(response, 200, { released: true });
              } else throw new DomainError("NOT_FOUND");
            } finally {
              work.dispose();
              response.removeListener("close", abort);
            }
          }
        }
      } else if (route === "/api/exports" && request.method === "GET") {
        json(response, 200, { entries: savedItems.list(), ...savedItems.state() });
      } else if (
        ["/api/exports/save", "/api/exports/cancel", "/api/cards/restore"].includes(route) &&
        request.method === "POST"
      ) {
        const input = await bodyJson(request, LIMITS.controlBytes); // Compact choice/command only, never bulk file bytes.
        const controller = new AbortController(); // HTTP page closure cancels transport and native work.
        const abort = () => controller.abort(); // This response owns only its own request.
        response.once("close", abort);
        try {
          json(
            response,
            200,
            route === "/api/exports/save"
              ? await savedItems.save(input, controller.signal)
              : route === "/api/cards/restore"
                ? await savedItems.importCard(input, controller.signal)
                : (exactObject(input, []), savedItems.cancel()),
          );
        } finally {
          response.off("close", abort);
        }
      } else if (
        ["/api/cards/files", "/api/cards/images"].includes(route) &&
        request.method === "GET"
      ) {
        requireCondition(["hosting", "joined"].includes(rooms.phase), "DISCONNECTED");
        if (route === "/api/cards/files") json(response, 200, { entries: content.list() });
        else {
          requireCondition(rooms.phase === "hosting", "FORBIDDEN");
          const controller = new AbortController(); // Cancelling the source picker cancels native scans and their staged writes.
          const abort = () => controller.abort(); // Response lifetime owns this scan.
          response.once("close", abort);
          let scan; // Classified validation/cleanup warnings from this explicit local source scan.
          try {
            scan = await mapEditor.assets.scan("CharacterImages", { signal: controller.signal });
          } finally {
            response.removeListener("close", abort);
          }
          json(response, 200, {
            warnings: [...scan.errors, ...scan.cacheCleanup.errors],
            entries: scan.available.map((record) => ({
              id: record.id,
              name: record.name,
              hash: record.original.hash,
            })), // record passed this scan; missing references remain in the registry.
          }); // record is local-only selection metadata.
        }
      } else if (route === "/api/cards/templates" && request.method === "GET") {
        requireCondition(rooms.phase === "hosting", "FORBIDDEN");
        json(response, 200, { entries: templates.list() });
      } else if (route?.startsWith("/api/cards/") && request.method === "POST") {
        const input = await bodyJson(
          request,
          route === "/api/cards/replace"
            ? Math.ceil(LIMITS.tokenOriginalBytes / 3) * 4 + LIMITS.controlBytes
            : route === "/api/cards/command"
              ? LIMITS.cardBytes + LIMITS.controlBytes
              : LIMITS.controlBytes,
        ); // Large name commands are staged separately; other controls stay bounded.
        requireCondition(!request.aborted && !response.destroyed, "CANCELLED");
        if (route === "/api/cards/create") json(response, 200, cards.create(input));
        else if (route === "/api/cards/clear-image") {
          exactObject(input, ["envelope"]);
          requireCondition(["hosting", "joined"].includes(rooms.phase), "DISCONNECTED");
          json(
            response,
            200,
            rooms.phase === "hosting"
              ? content.clearImage(rooms.host, rooms.host.gm, input.envelope)
              : await rooms.client.replica.request("card.upload.clear", input),
          );
        } else if (route === "/api/cards/file-info") {
          requireCondition(["hosting", "joined"].includes(rooms.phase), "DISCONNECTED");
          exactObject(input, ["id"]);
          const bytes = content.read(input.id); // Own local file only, revalidated again by replace before transmission.
          try {
            json(response, 200, { hash: imageHash(bytes) });
          } finally {
            bytes.fill(0);
          }
        } else if (route === "/api/cards/select-image") {
          requireCondition(rooms.phase === "hosting", "FORBIDDEN");
          exactObject(input, ["envelope", "id"]);
          json(response, 200, content.select(rooms.host, input.envelope, input.id));
        } else if (route === "/api/cards/details") json(response, 200, cards.details(input));
        else if (route === "/api/cards/template-preview") {
          requireCondition(rooms.phase === "hosting", "FORBIDDEN");
          exactObject(input, ["id"]);
          json(response, 200, { template: templates.open(input.id).template });
        } else {
          requireCondition(
            [
              "/api/cards/read",
              "/api/cards/command",
              "/api/cards/replace",
              "/api/cards/image",
            ].includes(route),
            "NOT_FOUND",
          );
          const controller = new AbortController(); // Response close cancels queued/in-flight resource work.
          const abort = () => controller.abort(); // No callback can resurrect closed card data.
          response.once("close", abort);
          request.socket.setTimeout(0); // Per-fragment/native-worker deadlines remain bounded during potentially large uploads.
          try {
            if (route === "/api/cards/image") {
              const lease = await cards.image(input, controller.signal); // lease owns compressed bytes until HTTP finishes or closes.
              try {
                response.writeHead(200, { "Content-Type": "image/png" });
                response.end(lease.bytes);
                await new Promise((resolve) =>
                  response.writableFinished ? resolve() : response.once("close", resolve),
                );
              } finally {
                // resolve releases the pin only after native HTTP write completion.
                lease.release();
              }
            } else {
              json(
                response,
                200,
                route === "/api/cards/replace"
                  ? await cards.replace(input, controller.signal)
                  : route === "/api/cards/command"
                    ? await cards.command(input, controller.signal)
                    : { content: await cards.read(input, controller.signal) },
              );
            }
          } finally {
            response.removeListener("close", abort);
          }
        }
      } else if (route === "/api/templates/list" && request.method === "GET") {
        requireCondition(rooms.phase === "idle" || rooms.phase === "failed", "FORBIDDEN");
        json(response, 200, { entries: templates.list() });
      } else if (
        ["/api/templates/open", "/api/templates/import", "/api/templates/save"].includes(route) &&
        request.method === "POST"
      ) {
        requireCondition(rooms.phase === "idle" || rooms.phase === "failed", "FORBIDDEN");
        const importing = route === "/api/templates/import"; // JSON string escaping can expand selected file bytes by at most six.
        const input = await bodyJson(
          request,
          LIMITS.templateBytes * (importing ? 6 : 1) + LIMITS.controlBytes,
        ); // Envelope allowance never changes the template's independent 4 MiB limit.
        requireCondition(rooms.phase === "idle" || rooms.phase === "failed", "FORBIDDEN"); // Recheck after asynchronous body receipt; joining cannot race an old offline request.
        requireCondition(!request.aborted && !response.destroyed, "CANCELLED");
        if (route === "/api/templates/open") {
          exactObject(input, ["id"]);
          json(response, 200, templates.open(input.id));
        } else json(response, 200, importing ? templates.import(input) : templates.save(input));
      } else if (route === "/api/scene/deletion" && request.method === "POST") {
        const input = await bodyJson(request); // Local GM-only confirmation details, never a remote scene enumeration.
        exactObject(input, ["worldId", "generation", "sceneId"]);
        requireCondition(rooms.phase === "hosting", "FORBIDDEN");
        const authority = rooms.host.authority; // Sole current world owner.
        requireCondition(
          authority.worldId === input.worldId && authority.generation === input.generation,
          "STALE",
        );
        const scene = authority.state.scenes.find((entry) => entry.sceneId === input.sceneId); // entry may include hidden contents for the GM confirmation.
        requireCondition(scene, "NOT_FOUND");
        json(response, 200, {
          maps: scene.maps.length,
          tokens: scene.tokens.length,
          impactHash: sceneDeletionImpact(scene),
        });
      } else if (
        ["/api/objects/library", "/api/objects/import", "/api/objects/preview"].includes(route) &&
        request.method === "POST"
      ) {
        const controller = new AbortController(); // Native decoding belongs to the HTTP/authority lifetime.
        const abort = () => controller.abort(); // Closed tab cancels work without retaining a worker.
        response.once("close", abort);
        try {
          const input = await bodyJson(
            request,
            route.endsWith("/import")
              ? Math.ceil(LIMITS.objectOriginalBytes / 3) * 4 + ENGINE.settingsBytes
              : LIMITS.controlBytes,
          ); // Exact base64 bound plus safe metadata.
          const result = await objects.request(route.split("/").at(-1), input, controller.signal); // Only local hosting GM can inventory/import material.
          if (result.kind === "image") {
            response.writeHead(200, { "Content-Type": "image/png" });
            response.end(result.bytes);
          } else json(response, 200, result);
        } finally {
          response.removeListener("close", abort);
        }
      } else if (route === "/api/maps/cancel" && request.method === "POST") {
        const input = await bodyJson(request); // Local cancellation has no file or command capability.
        exactObject(input, ["sceneId"]);
        json(response, 200, mapEditor.cancel(input.sceneId));
      } else if (route === "/api/maps/open" && request.method === "POST") {
        const input = await bodyJson(request); // Exact local scene/floor; no role or external path accepted.
        exactObject(input, ["sceneId", "floor"]);
        json(response, 200, await mapEditor.open(input.sceneId, input.floor));
      } else if (route === "/api/maps/edit" && request.method === "POST") {
        json(response, 200, await mapEditor.request(await bodyJson(request)));
      } else if (route === "/api/maps/import" && request.method === "POST") {
        requireCondition(rooms.phase === "hosting", "FORBIDDEN");
        const input = await bodyJson(
          request,
          Math.ceil(LIMITS.mapOriginalBytes / 3) * 4 + ENGINE.settingsBytes,
        ); // Base64's exact 4/3 expansion plus bounded metadata, local GM only.
        requireCondition(input.action === "import");
        json(response, 200, await mapEditor.request(input));
      } else if (route === "/api/maps/image" && request.method === "POST") {
        const input = await bodyJson(request); // Preview may reference a registered asset before placing it.
        exactObject(input, ["editorId", "assetId"]);
        mapEditor.context();
        requireCondition(
          [...mapEditor.drafts.values()].some(
            (draft) => draft.editorId === input.editorId && Boolean(input.editorId),
          ),
          "STALE",
        ); // draft binds a live local editor capability.
        const record = mapEditor.assets.record(input.assetId); // No filename/path input reaches disk.
        requireCondition(record.category === "Maps");
        const resolved = mapEditor.assets.resolve(record.id, {}); // Missing/corrupt is an explicit virtual result.
        if (resolved.kind === "virtual") json(response, 200, resolved);
        else {
          response.writeHead(200, { "Content-Type": "image/png" });
          response.end(resolved.bytes);
        }
      } else if (
        ["/api/scene/configuration", "/api/scene/prepare", "/api/scene/report"].includes(route) &&
        request.method === "POST"
      ) {
        const input = await bodyJson(request); // Strict scene IDs and nonce, no arbitrary resource body.
        const controller = new AbortController(); // Response lifetime owns configuration and sequential prefetch cancellation.
        const abort = () => controller.abort(); // abort terminates current resource at its bounded fragment boundary.
        response.once("close", abort);
        request.socket.setTimeout(0); // Work has bounded per-resource timeouts; a full scene may exceed the generic HTTP idle timeout.
        try {
          const result = route.endsWith("/configuration")
            ? await sceneConfiguration(rooms, input, controller.signal)
            : route.endsWith("/prepare")
              ? await prepareScene(rooms, input, controller.signal)
              : rooms.phase === "hosting"
                ? rooms.host.loading.report(rooms.host.gm, input)
                : await rooms.client?.replica.request("scene.report", input, controller.signal); // result comes only from the authenticated room owner.
          requireCondition(Boolean(result), "DISCONNECTED");
          json(response, 200, result);
        } finally {
          response.removeListener("close", abort);
        }
      } else if (route === "/api/resource/release" && request.method === "POST") {
        const input = await bodyJson(request); // Local lease capabilities do not carry paths or grant permission.
        exactObject(input, ["leaseId"]);
        requireCondition(typeof input.leaseId === "string" && input.leaseId.length <= 128);
        rooms.client?.resources?.releaseDelivery(input.leaseId);
        json(response, 200, { released: true });
      } else if (route === "/api/icons/refresh" && request.method === "POST") {
        requireCondition(rooms.phase === "hosting", "FORBIDDEN");
        const input = await bodyJson(request); // Only the current authority and catalog cursors are accepted.
        const controller = new AbortController(); // A closed browser request cancels the pending scan.
        const abort = () => controller.abort();
        response.once("close", abort);
        request.socket.setTimeout(0); // A full catalog can exceed the ordinary idle timer; decoder and scan work remain bounded.
        try {
          await loads.refreshIcons(input, controller.signal);
          json(response, 200, { room: rooms.state() });
        } finally {
          response.removeListener("close", abort);
        }
      } else if (route === "/api/icons/retry" && request.method === "POST") {
        const input = await bodyJson(request); // Explicit bounded retry; no remote command or path.
        exactObject(input, []);
        requireCondition(["hosting", "joined"].includes(rooms.phase), "DISCONNECTED");
        rooms.client?.icons.retry();
        json(response, 200, { retried: true });
      } else if (route === "/api/icons/warnings" && request.method === "GET") {
        requireCondition(rooms.phase === "hosting", "FORBIDDEN");
        json(response, 200, {
          invalid: rooms.host.icons.warnings.length,
          missing: rooms.host.icons.missing(rooms.host.authority.state),
        });
      } else if (
        ["/api/scene/image", "/api/icons/image"].includes(route) &&
        request.method === "POST"
      ) {
        const input = await bodyJson(request); // Exact context is validated by the local GM/PL adapter.
        requireCondition((route === "/api/icons/image") === Object.hasOwn(input, "iconId"));
        if (rooms.phase === "joined") {
          const client = rooms.client; // Capture lifetime; a later room cannot receive these bytes.
          const controller = new AbortController(); // HTTP cancellation stops remote work after at most the current fragment.
          const abort = () => controller.abort(); // Response close covers browser fetch cancellation after the request body is consumed.
          response.once("close", abort);
          let lease; // Verified LRU pin; held until HTTP finish/close, never persisted.
          try {
            lease = Object.hasOwn(input, "iconId")
              ? await client.icons.request(input, controller.signal)
              : await client.resources.request(input, controller.signal);
            if (Object.hasOwn(input, "iconId")) validatePlayerIcon(client, input);
            else if (Object.hasOwn(input, "objectId")) validatePlayerObject(client, input);
            else if (Object.hasOwn(input, "tokenId")) validatePlayerToken(client, input);
            else validatePlayerImage(client, input);
            requireCondition(!controller.signal.aborted && rooms.client === client, "CANCELLED");
            const leaseId = client.resources.holdDelivery(lease); // Pin through native decode; browser abort/ack or room context revokes it.
            const httpLease = client.resources.memory.acquire(lease.descriptor.hash); // Independent native-write reference survives an early browser release call.
            response.once("finish", httpLease.release);
            response.once("close", httpLease.release);
            response.writeHead(200, {
              "Content-Type": "image/png",
              "X-Image-Hash": lease.descriptor.hash,
              "X-Image-Name": encodeURIComponent(lease.name),
              "X-Resource-Lease": leaseId,
            });
            response.once("close", () => {
              if (!response.writableFinished) client.resources.releaseDelivery(leaseId);
            });
            response.end(lease.bytes);
          } catch (error) {
            lease?.release();
            throw error;
          } finally {
            response.removeListener("close", abort);
          }
          return;
        }
        requireCondition(rooms.phase === "hosting", "DISCONNECTED");
        const resolved = Object.hasOwn(input, "iconId")
          ? (() => {
              const source = rooms.host.icons.resource(rooms.host.authority, rooms.host.gm, input); // Serve the current frozen catalog bytes.
              return {
                kind: "image",
                bytes: source.read(),
                record: { game: { hash: source.descriptor.hash }, name: source.name },
              };
            })()
          : Object.hasOwn(input, "objectId")
            ? (() => {
                const source = objectResource(rooms.host.authority, files, rooms.host.gm, input); // Authorized current object, including hidden GM contents.
                source.verify();
                return {
                  kind: "image",
                  bytes: source.read(),
                  record: { game: { hash: source.descriptor.hash }, name: source.name },
                };
              })()
            : Object.hasOwn(input, "tokenId")
              ? (() => {
                  const source = tokenResource(rooms.host.authority, files, rooms.host.gm, input); // Current GM scene capability, with original integrity verification.
                  source.verify();
                  return {
                    kind: "image",
                    bytes: source.read(),
                    record: { game: { hash: source.descriptor.hash }, name: "" },
                  };
                })()
              : sceneImage(rooms, files, input); // GM keeps synchronous validate/read/response.
        if (resolved.kind === "image") {
          response.writeHead(200, {
            "Content-Type": "image/png",
            "X-Image-Hash": resolved.record.game.hash,
            "X-Image-Name": encodeURIComponent(resolved.record.name),
          });
          response.end(resolved.bytes);
        } else json(response, 200, resolved);
      } else if (route === "/api/tools/state" && request.method === "GET")
        json(response, 200, { state: rooms.toolState() });
      else if (route === "/api/state" && request.method === "GET")
        // Browser startup gets this core's connection version even before there is a room.
        json(response, 200, {
          ready: true,
          appVersion: ROOM.appVersion,
          settings,
          catalog,
          room: rooms.state(),
        });
      else if (route === "/api/room/state" && request.method === "GET") {
        const room = rooms.state(); // No catalog transfer on frequent room/history polling.
        const tag = JSON.stringify([
          room.phase,
          room.security,
          room.synchronizing,
          room.resetSerial,
          room.snapshot?.roomId,
          room.snapshot?.projection.worldId,
          room.snapshot?.sequence,
          room.snapshot?.projection.histories.rolls.revision,
          room.snapshot?.windowId,
          room.warning,
          room.error,
          room.cleanupFailures,
          room.network,
          room.saves,
        ]); // Public metadata only; no chat text in ETag or logs.
        response.setHeader("ETag", `"${createHash("sha256").update(tag).digest("hex")}"`);
        if (request.headers["if-none-match"] === response.getHeader("ETag")) {
          response.writeHead(304);
          response.end();
        } else json(response, 200, { room });
      } else if (route?.startsWith("/api/room/") && request.method === "POST") {
        const body = await bodyJson(request, LIMITS.controlBytes); // Full form fits local envelope; remote login remains independently capped at 16KB.
        request.socket.setTimeout(LIMITS.joinTimeoutMs + ENGINE.requestTimeoutMs);
        if (route === "/api/room/host") json(response, 200, { room: await rooms.create(body) });
        else if (route === "/api/room/security-ack") {
          exactObject(body, ["revision"]);
          rooms.security.acknowledge(body.revision);
          json(response, 200, { room: rooms.state() });
        } else if (route === "/api/room/command") json(response, 200, await rooms.command(body));
        else if (route === "/api/room/tools") json(response, 200, await rooms.tool(body));
        else if (route === "/api/room/window") json(response, 200, await rooms.rotate(body));
        else if (route === "/api/room/firewall")
          json(response, 200, { room: rooms.firewall(body) });
        else if (route === "/api/room/join") json(response, 200, { room: await rooms.join(body) });
        else if (route === "/api/room/close") {
          exactObject(body, []);
          await rooms.close();
          json(response, 200, { room: rooms.state() });
        } else if (route === "/api/room/password") {
          exactObject(body, []);
          json(response, 200, { password: rooms.generatePassword() });
        } else throw new DomainError("NOT_FOUND");
      } else if (route === "/api/settings/dice-popup-position" && request.method === "POST") {
        const position = validateDicePopupPosition(await bodyJson(request)); // Only the current room and two integer coordinates are accepted.
        const room = rooms.state(); // Authenticated local view, separate from remote command and projection handling.
        requireCondition(room.snapshot?.roomId === position.roomId && !room.synchronizing, "STALE");
        const remaining = settings.dicePopupPositions.filter(
          (entry) => entry.roomId !== position.roomId,
        ); // entry refers to a different previously visited room.
        const dicePopupPositions = [position, ...remaining].slice(0, ENGINE.dicePopupPositions); // Most recently completed moves come first.
        commitSettings({ ...settings, dicePopupPositions });
        json(response, 200, { position });
      } else if (route === "/api/settings" && request.method === "POST") {
        const input = validateSettings(await bodyJson(request)); // Older settings forms can hold an outdated copy of the position list.
        const next = { ...input, dicePopupPositions: settings.dicePopupPositions }; // This route preserves the core's latest position list.
        requireCondition(
          rooms.phase !== "joined" ||
            (next.autosave === settings.autosave &&
              next.autosaveMinutes === settings.autosaveMinutes),
          "AUTH",
        );
        requireCondition(new Translator(catalog).languages.includes(next.language));
        commitSettings(next);
        saves.configure();
        json(response, 200, { settings });
      } else if (route === "/api/catalog/reload" && request.method === "POST") {
        exactObject(await bodyJson(request), []);
        catalog = loadCatalog(options.sourceRoot);
        json(response, 200, { catalog });
      } else if (route === "/api/shutdown" && request.method === "POST") {
        exactObject(await bodyJson(request), []);
        json(response, 200, { stopping: true });
        void close();
      } else throw new DomainError("NOT_FOUND");
    } catch (error) {
      // error is sanitized; never expose raw stack, paths or sensitive values.
      if (!response.headersSent)
        json(response, error.code === "AUTH" ? 403 : error.code === "NOT_FOUND" ? 404 : 400, {
          error: publicError(error),
        });
      else response.end();
    }
  }

  const server = http.createServer({ maxHeaderSize: ENGINE.settingsBytes }, (request, response) => {
    void handle(request, response);
  }); // request/response belong to one HTTP exchange.
  server.requestTimeout = ENGINE.requestTimeoutMs;
  server.headersTimeout = ENGINE.requestTimeoutMs;
  server.setTimeout(ENGINE.requestTimeoutMs, (socket) => socket.destroy()); // socket is an idle/slow local request connection.
  await new Promise((resolve, reject) => {
    // resolve/reject settle listener initialization.
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  }).catch((error) => {
    throw error.code === "EADDRINUSE" ? new DomainError("PORT") : error;
  }); // error is startup failure.
  origin = `http://127.0.0.1:${server.address().port}`;
  rooms.apiPort = server.address().port; // Native helper always calls this core's actual loopback endpoint.
  log.record("START");
  /** Stop listeners, idle sockets and active requests within a bounded grace period. */
  async function close() {
    if (stopping) return;
    stopping = true;
    mapEditor.clear();
    await rooms.close();
    await new Promise((resolve) => {
      // resolve signals listener release.
      const deadline = setTimeout(() => server.closeAllConnections(), ENGINE.shutdownTimeoutMs); // Bounded shutdown fallback.
      deadline.unref();
      server.close(() => {
        clearTimeout(deadline);
        resolve();
      });
      server.closeIdleConnections();
    });
    log.record("STOP");
  }
  return {
    origin,
    launchUrl: `${origin}/#${token}`,
    close,
    server,
    files,
    log,
    rooms,
    mapEditor,
    musicAssets,
    saves,
    backups,
    savedItems,
  };
}
