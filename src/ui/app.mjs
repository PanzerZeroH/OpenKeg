import { SecurityUI } from "/security-ui.mjs";
import { MusicUI } from "/music-ui.mjs";
import { SavesUI } from "/saves-ui.mjs";
import { BackupsUI } from "/backups-ui.mjs";
import { Translator } from "/i18n.mjs";
import { element, button, panel, confirmDialog, preservePanelSizes } from "/components.mjs";
import { RoomUI, peopleList, roomCode } from "/room-ui.mjs";
import { ChatUI } from "/chat-ui.mjs";
import { DiceUI } from "/dice-ui.mjs";
import { CHAT } from "/chat.mjs";
import { SceneUI } from "/scene-ui.mjs";
import { TemplateEditorUI } from "/template-editor-ui.mjs";
import { ObjectsUI } from "/objects-ui.mjs";
import { CardsUI } from "/cards-ui.mjs";
import { ExportsUI } from "/exports-ui.mjs";
import { SaveWork } from "/save-work.mjs";
import { PersonalSettingsUI, bindingHint } from "/personal-settings-ui.mjs";

/** Root survives language changes; scene/chat nodes survive system tab changes. */
const root = document.querySelector("#app");
/** Browser request lifetime; pagehide and shutdown cancel pending work. */
const lifetime = new AbortController();
/** Shared wire version; changes require matching exact application versions on both cores. */
const COMMAND_PROTOCOL_VERSION = 1;
/** Incident modal has an independent lifetime from room/scene views. */
const securityUI = new SecurityUI({
  api,
  text: (id, params) => translator.text(id, params),
  error: showError,
});
/** Current catalog-backed translator. */
let translator;
/** Persisted personal preferences copied from the core. */
let settings;
/** Current catalog used to rebuild language names dynamically. */
let catalog;
/** Version of this local core, read at startup and reused across language and room changes. */
let appVersion;
/** Notification region, replaced on whole-view render only. */
let notification;
/** Workspace opens only for the role confirmed by the local core. */
let workspaceRole = null;
/** Sanitized room state; no password/private key. */
let room = { phase: "idle", role: null, snapshot: null };
/** GM explicitly enters after reviewing the generated code. */
let entered = false;
/** Last visible world identity survives temporary resync; a new world discards all old workspace nodes. */
let visibleWorld = null;
/** Active system page remains independent of scene choice and translations. */
let systemTab = "scene";
/** Scene navigation owns cancellable work and local cameras; all commands use the existing core. */
const sceneUI = new SceneUI({
  api,
  preferences: () => settings,
  room: () => room,
  text: (id, params) => translator.text(id, params),
  update: updateRoom,
  notify,
  error: showError,
  confirm: (titleId, bodyId, params) =>
    confirmDialog({ text: (id) => translator.text(id, params) }, titleId, bodyId), // params supplies current association counts; id selects the sole catalog.
  openCard: (id) => cardsUI.open(id), // id is an authorized scene token card reference.
  cardLabel: (card) => cardsUI.label(card), // card is a readable manifest with the same bounded name and stable fallback as the sidebar.
  refreshCards: () => cardsUI.refresh(),
}); // id/params/titleId/bodyId refer to the single catalog.
/** Personal settings are shared by all scenes, persisted by the existing local atomic service. */
const personalSettings = new PersonalSettingsUI({
  preferences: () => settings,
  room: () => room,
  text: (id, params) => translator.text(id, params),
  error: showError,
  command: (...args) => sceneUI.command(...args), // args follow the existing GM-authorized shared-settings contract.
  save: async (patch) => {
    // patch contains only validated changed personal fields.
    settings = (await api("/api/settings", { ...settings, ...patch })).settings;
    sceneUI.viewport.input?.rebind(settings.bindings);
    sceneUI.viewport.tools.cancel();
    for (const hint of document.querySelectorAll(".scene-key-hint"))
      hint.textContent = bindingHint((id) => translator.text(id), settings.bindings); // hint/id update live help immediately after successful disk commit.
  },
});
/** One page-memory chat owner survives language renders; room transitions cancel its pending work. */
const chatUI = new ChatUI({
  api,
  text: (id, params) => translator.text(id, params),
  room: () => room,
  update: updateRoom,
}); // id/params select the shared catalog only.
/** Shared room-scoped dice composer/toggle; id/params refer only to the single catalog. */
const diceUI = new DiceUI({
  api,
  text: (id, params) => translator.text(id, params),
  room: () => room,
  update: updateRoom,
  positionSaveFailed: () => {
    if (!lifetime.signal.aborted) notify("dice.positionSaveFailed");
  },
});
/** Floating cards share the actual room and GM secret toggle, never a second dice composer. */
const cardsUI = new CardsUI({
  api,
  text: (id, params) => translator.text(id, params),
  room: () => room,
  update: updateRoom,
  error: showError,
  secret: () => diceUI.secret,
  tokens: () => sceneUI.viewport.tokens,
  saveCard: (id) => void saveWork.saveCard(id), // id is a readable floating-card identity; direct save never changes navigation.
  saveWork: () => saveWork, // Shared room owner survives closing/reopening cards and language changes.
}); // id/params select the common catalog.
/** Material preferences and creation share the real scene camera/authority. */
const objectsUI = new ObjectsUI(
  {
    api,
    room: () => room,
    text: (id, params) => translator.text(id, params),
    update: updateRoom,
    error: showError,
  },
  sceneUI.viewport,
); // id/params select the unique catalog.
/** Room-scoped audio stays alive across all system-tab/scene/language renders. */
const musicUI = new MusicUI({
  api,
  room: () => room,
  preferences: () => settings,
  text: (id, params) => translator.text(id, params),
  saveVolume: async (volume) => {
    // id/params/volume select catalog text and the one local preference.
    settings = (await api("/api/settings", { ...settings, volume })).settings;
  },
});
/** Conditional local polling cursor contains metadata only; never browser-persisted. */
const savesUI = new SavesUI({
  api,
  preferences: () => settings,
  text: (id, params) => translator.text(id, params), // id/params refer to the sole catalog.
  configure: async (patch) => {
    settings = (await api("/api/saves/settings", patch)).settings;
  }, // patch contains only autosave preferences.
});
/** GM-only complete backup UI shares the sole catalog and authenticated API. */
const backupsUI = new BackupsUI({
  api,
  text: (id, params) => translator.text(id, params), // id/params are catalog lookup inputs.
  openSaves: () => {
    systemTab = "saves";
    render();
  }, // A completed import offers the actual next step without changing the room until explicit loading.
});
/** Single room-scoped save owner; GM/PL core authorization remains distinct. */
const saveWork = new SaveWork({
  api,
  room: () => room,
  canSaveCard: (id) => cardsUI.canSaveCard(id), // id is rechecked against any open card's pending drafts before the explicit save click.
  text: (id, params) => translator.text(id, params),
  changed: () => {
    exportsUI.paint();
    cardsUI.refreshSaves();
  }, // Metadata-only refresh preserves existing card fields, focus and nested scroll.
  notice: showError, // Sanitized feedback uses the existing workspace notification, including after card close.
}); // id/params select the sole catalog.
/** PL material panel owns its selection only; complete cards save from floating windows. */
const exportsUI = new ExportsUI({
  room: () => room,
  text: (id, params) => translator.text(id, params), // id/params select the same catalog.
  work: saveWork,
});
/** Conditional local polling cursor contains metadata only; never browser-persisted. */
let roomTag = null;
/** Transient forms reuse the same translator/API as the application. */
const roomUI = new RoomUI({
  unlockAudio: () => {
    void musicUI.enable();
  }, // Called synchronously by the actual join gesture, before asynchronous login.
  api,
  text: (id, params) => translator.text(id, params),
  render,
  error: showError,
  update: updateRoom,
  confirm: () => confirmDialog(translator, "network.consentTitle", "network.consentBody"),
  enter: () => {
    entered = true;
    void musicUI.enable(); // Actual entry click attempts local audio unlock only.
    updateRoom(room);
    render();
  },
}); // id/params are system message lookup inputs.

/** @param {object} next Authenticated core state; polling never overwrites in-progress form values. */
function updateRoom(next) {
  if (
    room.snapshot &&
    next.snapshot &&
    room.snapshot.roomId === next.snapshot.roomId &&
    BigInt(next.snapshot.sequence) < BigInt(room.snapshot.sequence)
  )
    return; // Late local HTTP response cannot roll back confirmed history or resurrect an old world.
  const changed = room.phase !== next.phase; // Only transitions require replacing the outer UI.
  if (changed && next.phase === "idle") roomUI.guide.reset(); // Optional network drafts do not survive room closure/cancel.
  if (room.role === "pl" && next.phase === "failed" && next.error?.code === "DISCONNECTED") {
    roomUI.ended = true; // The scene is torn down immediately below; acknowledgement never delays native transfer cleanup.
    roomUI.mode = "join";
    roomUI.password = "";
    roomUI.code = ""; // A new room requires a newly supplied connection code, never automatic reconnect.
  }
  const rosterChanged =
    JSON.stringify(room.snapshot?.participants) !== JSON.stringify(next.snapshot?.participants); // Avoid replacing selectable identities every poll.
  const reset = Boolean(
    visibleWorld &&
    ((next.snapshot && visibleWorld !== next.snapshot.projection.worldId) ||
      (next.role === room.role && next.resetSerial !== room.resetSerial)),
  ); // Reset notice precedes slow snapshot installation; ordinary same-world resync retains UI preferences.
  if (reset || (room.role && !next.role)) {
    systemTab = "scene";
    sceneUI.menuId = null;
    sceneUI.renameId = null;
    sceneUI.draft = "";
    chatUI.clear();
    diceUI.clear(Boolean(reset && next.role));
    cardsUI.clear();
    objectsUI.clear();
    sceneUI.mapEditor.unmount();
    sceneUI.session.observe(null);
    for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close("cancel"); // dialog belongs to obsolete local interaction; close resolves pending confirmations safely.
    if (reset) visibleWorld = null;
  }
  if (
    room.snapshot &&
    next.snapshot &&
    room.snapshot.roomId === next.snapshot.roomId &&
    room.snapshot.projection.worldId === next.snapshot.projection.worldId &&
    BigInt(next.snapshot.projection.histories.rolls.revision) <
      BigInt(room.snapshot.projection.histories.rolls.revision)
  )
    return; // A late same-sequence GM HTTP response cannot roll back a private result.
  if (next.snapshot) visibleWorld = next.snapshot.projection.worldId;
  if (!next.role) visibleWorld = null;
  const networkChanged = JSON.stringify(room.network) !== JSON.stringify(next.network); // Refresh only diagnostics, preserving scene/form nodes.
  const downloadsChanged =
    room.snapshot?.projection.settings.allowDownloads !==
    next.snapshot?.projection.settings.allowDownloads; // Rebuild navigation only when the authoritative permission changes.
  room = next;
  saveWork.observe(next);
  if (
    next.role !== "gm" &&
    !next.snapshot?.projection.settings.allowDownloads &&
    systemTab === "exports"
  )
    systemTab = "scene";
  savesUI.observe(next);
  backupsUI.observe(next);
  if (next.saves?.error && translator) showError(next.saves.error);
  musicUI.observe(next);
  sceneUI.session.observe(next.snapshot?.projection, next.synchronizing);
  workspaceRole = room.role === "pl" ? "pl" : room.role === "gm" && entered ? "gm" : null;
  if (!room.role) entered = false;
  if ((changed || reset || downloadsChanged) && translator) render();
  if (reset) notify("room.reset");
  const network = document.querySelector("#room-network"); // Either creation result or GM settings, never PL controls.
  if (network && networkChanged) network.replaceWith(roomUI.networkView(room.network));
  const people = document.querySelector("#room-people"); // Roster updates preserve scene/chat DOM and active system tab.
  if (people && rosterChanged)
    people.replaceChildren(peopleList(room.snapshot, (id) => translator.text(id))); // id is a shared catalog ID.
  const downloads = document.querySelector('[data-action="downloads"]'); // Shared-setting control reflects authoritative state only.
  if (downloads) {
    downloads.disabled = !room.snapshot || room.synchronizing;
    downloads.setAttribute(
      "aria-pressed",
      String(room.snapshot?.projection.settings.allowDownloads ?? false),
    );
  }
  if (room.synchronizing) notify("room.syncing");
  chatUI.refresh();
  diceUI.refresh();
  cardsUI.refresh();
  sceneUI.refresh();
  objectsUI.observe();
  if (translator) securityUI.observe(next.security);
}
/** Health poll interval in milliseconds (local lifecycle responsiveness). */
const HEALTH_INTERVAL_MS = CHAT.pollMs;
/** Poll timer ownership belongs to this page. */
let healthTimer;
/** Offline drafts survive language rerenders but never enter a room or persistent browser store. */
const templateEditor = new TemplateEditorUI({
  api,
  text: (id, params) => translator.text(id, params),
  render,
  error: showError,
  confirm: (titleId, bodyId) => confirmDialog(translator, titleId, bodyId),
}); // id/params/titleId/bodyId select the shared catalog.

/** @param {string} route Allow-listed API route. @param {object|undefined} body JSON mutation, if supplied.
 * @param {AbortSignal} signal Feature lifetime, combined with the page's lifetime. */
async function api(route, body, signal = lifetime.signal) {
  const response = await fetch(route, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "X-TRPG-Request": "1",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([lifetime.signal, signal]),
    cache: "no-store",
  }); // Authenticated same-origin exchange.
  const result = await response.json(); // Sanitized core response.
  if (!response.ok) throw result.error;
  return result;
}

/** @param {string} id System text ID. @param {object} params Safe interpolation values. */
function notify(id, params = {}) {
  notification.textContent = translator.text(id, params);
}

/** @param {unknown} error Stable core error or network failure. */
function showError(error) {
  if (!lifetime.signal.aborted) notify(error?.textId ?? "status.offline", error?.params ?? {});
}

/** Language changes persist in the core before UI state changes; failure keeps previous language. */
function languageControl() {
  const label = element("label", "language", translator.text("language.label")); // Visible accessible label.
  const select = element("select"); // New columns appear without code changes.
  // language is a discovered catalog column code.
  for (const language of translator.languages) {
    const option = element("option", "", catalog["language.name"]?.[language] || language); // Endonym or code fallback.
    option.value = language;
    option.selected = language === translator.language;
    select.append(option);
  }
  select.addEventListener("change", async () => {
    select.disabled = true;
    try {
      const result = await api("/api/settings", { ...settings, language: select.value }); // Only change language in validated preferences.
      settings = result.settings;
      translator = new Translator(catalog, settings.language);
      render();
    } catch (error) {
      select.value = translator.language;
      showError(error);
    } finally {
      // Preserve selected language on write failure.
      select.disabled = false;
    }
  });
  label.append(select);
  return label;
}

/** Build the shared work container; only left panel content is replaced on tab switch. */
function workspace() {
  const layout = element("div", "workspace"); // Fixed region grid in the 16:9 frame.
  const sidebar = element("aside", "sidebar panel"); // Independently scrollable system area.
  const navigation = element("nav", "system-tabs"); // System navigation separate from scenes.
  const content = element("div", "panel-content"); // Only mutable region on system selection.
  const tabs =
    workspaceRole === "gm"
      ? ["scene", "people", "cards", "objects", "dice", "music", "saves", "backups", "settings"]
      : [
          "scene",
          "people",
          "cards",
          "dice",
          "music",
          ...(room.snapshot?.projection.settings.allowDownloads ? ["exports"] : []),
          "settings",
        ]; // Save entry exists only with the current GM permission.
  /** @param {string} tab Selected system tab ID. */
  function selectTab(tab) {
    systemTab = tab;
    // control is a persistent tab button.
    for (const control of navigation.children)
      control.setAttribute("aria-pressed", String(control.dataset.tab === tab));
    content.replaceChildren(
      element("h2", "", translator.text(`shell.${tab}`)),
      element("p", "muted", translator.text("status.unavailable")),
    );
    if (tab === "settings") {
      content.replaceChildren(element("h2", "", translator.text("shell.settings")));
      if (room.snapshot) personalSettings.render(content);
      if (room.role === "gm" && room.snapshot) {
        const downloads = button(translator.text("room.downloads"), async () => {
          const snapshot = room.snapshot; // Capture the exact world/revision before asynchronous submission.
          if (!snapshot || room.synchronizing) return;
          downloads.disabled = true;
          try {
            const input = {
              windowId: snapshot.windowId,
              command: {
                protocolVersion: COMMAND_PROTOCOL_VERSION,
                commandId: crypto.randomUUID(),
                worldId: snapshot.projection.worldId,
                generation: snapshot.projection.generation,
                entityId: snapshot.projection.worldId,
                revision: snapshot.projection.settingsRevision,
                kind: "room.settings",
                payload: { allowDownloads: !snapshot.projection.settings.allowDownloads },
              },
            }; // Preserve command identity/revision on a confirmed-not-applied ledger-full result.
            try {
              await api("/api/room/command", input);
            } catch (error) {
              if (error.code !== "DEDUP_FULL") throw error;
              input.windowId = (
                await api("/api/room/window", { windowId: input.windowId })
              ).windowId;
              await api("/api/room/command", input); // Exactly one rollover retry; never retry unknown outcomes with a new commandId.
            }
            updateRoom((await api("/api/state")).room);
            notify("room.settingSaved");
          } catch (error) {
            showError(error);
          } finally {
            downloads.disabled = !room.snapshot || room.synchronizing;
          }
        }); // This authority flag controls entry, transport authorization and final publication.
        downloads.dataset.action = "downloads";
        downloads.setAttribute(
          "aria-pressed",
          String(room.snapshot.projection.settings.allowDownloads),
        );
        content.prepend(downloads); // GM download control remains at the top of settings, separate from personal preferences.
        sceneUI.viewport.tokens.settings(content);
      }
      if (room.role === "gm" && room.network) content.append(roomUI.networkView(room.network));
      content.append(
        button(translator.text("language.reload"), async () => {
          try {
            catalog = (await api("/api/catalog/reload", {})).catalog;
            translator = new Translator(catalog, settings.language);
            render();
            notify("status.reloaded");
          } catch (error) {
            showError(error);
          } // Failed reload retains last valid catalog.
        }),
        element("p", "app-version muted", appVersion), // Keep the read-only version last for both roles.
      );
    }
    if (tab === "people" && room.snapshot) {
      const people = element("div"); // Safe roster target updates independently of the shell.
      people.id = "room-people";
      people.append(peopleList(room.snapshot, (id) => translator.text(id))); // id is a shared system text ID.
      content.replaceChildren(element("h2", "", translator.text("shell.people")), people);
      if (room.role === "gm") content.append(roomCode(room.code, (id) => translator.text(id))); // id uses the only language catalog.
    }
    if (tab === "music") content.replaceChildren(musicUI.panel());
    if (tab === "saves" && room.role === "gm") content.replaceChildren(savesUI.panel());
    if (tab === "backups" && room.role === "gm") content.replaceChildren(backupsUI.panel());
    if (
      tab === "exports" &&
      room.role === "pl" &&
      room.snapshot?.projection.settings.allowDownloads
    )
      content.replaceChildren(exportsUI.panel());
    if (tab === "dice") content.replaceChildren(diceUI.view());
    if (tab === "cards") content.replaceChildren(cardsUI.panel());
    if (tab === "objects") content.replaceChildren(objectsUI.panel());
    if (tab === "scene") {
      content.replaceChildren(sceneUI.panel());
      sceneUI.viewport.paint();
    }
  }
  // tab is a stable navigation ID independent of its translated title.
  for (const tab of tabs) {
    const control = button(translator.text(`shell.${tab}`), () => selectTab(tab)); // Accessible native system tab.
    control.dataset.tab = tab;
    navigation.append(control);
  }
  sidebar.append(navigation);
  if (workspaceRole === "gm") sidebar.append(diceUI.secretControl());
  sidebar.append(content);
  const sceneArea = element("section", "scene-area"); // Persistent future renderer host.
  const sceneTabs = element(
    "nav",
    "scene-tabs",
    translator.text(room.role ? "room.connected" : "status.noRoom"),
  ); // Independent scene navigation.
  sceneTabs.id = "scene-tabs";
  sceneTabs.setAttribute("aria-label", translator.text("scene.tabs"));
  sceneTabs.replaceChildren(...sceneUI.tabs());
  const scene = element(
    "div",
    "scene",
    translator.text(room.role ? "room.noScene" : "status.noRoom"),
  ); // No fake map/room contents.
  scene.id = "scene-host";
  scene.tabIndex = 0;
  scene.dataset.sceneId = sceneUI.session.sceneId ?? "";
  scene.replaceChildren(sceneUI.sceneView());
  sceneArea.append(sceneTabs, scene);
  const toolbar = element("aside", "toolbar panel"); // Independent right-hand controls.
  // tool is a stable future tool identifier.
  for (const tool of [
    "top",
    "center",
    "coordinates",
    "objectPriority",
    "measure",
    "point",
    ...(workspaceRole === "gm" ? ["fog"] : []),
  ])
    toolbar.append(
      ["top", "center", "coordinates"].includes(tool)
        ? sceneUI.viewport.tool(tool)
        : tool === "objectPriority"
          ? (() => {
              const control = button(translator.text("shell.objectPriority"), () => {
                // Local independent toggle, same viewport survives language/tab changes.
                sceneUI.viewport.objectPriority = !sceneUI.viewport.objectPriority;
                control.setAttribute("aria-pressed", String(sceneUI.viewport.objectPriority));
              });
              control.dataset.sceneTool = tool;
              control.setAttribute("aria-pressed", String(sceneUI.viewport.objectPriority));
              return control;
            })()
          : sceneUI.viewport.tools.control(tool),
    );
  if (workspaceRole === "gm") toolbar.append(sceneUI.viewport.tools.fog.controls());
  sceneUI.viewport.tools.refreshButtons();
  const chat = chatUI.view(); // Independent from system tab/scene selection and renderer readiness.
  const rolls = diceUI.historyView(); // Persistent bottom authority results, isolated from chat.
  const notices = panel(translator.text("shell.notifications")); // Bottom-right feedback and one language entry.
  notices.append(notification, languageControl());
  musicUI.notices(notices);
  const messages = element("div", "message-row"); // Bottom layout has equal chat/roll columns and a wider independent notice area.
  messages.append(chat, rolls, notices);
  layout.append(sidebar, sceneArea, toolbar, messages);
  selectTab(tabs.includes(systemTab) ? systemTab : "scene");
  return layout;
}

function render() {
  document.documentElement.lang = translator.language;
  document.title = translator.text("app.title");
  const frame = element("div", "frame"); // 16:9 whole application surface.
  if (workspaceRole && !templateEditor.active) frame.classList.add("workspace-frame"); // Release the old header reservation only in the running workspace.
  if (templateEditor.active) frame.classList.add("template-frame");
  const header = element("header", "header"); // Product title and genuine local lifecycle action.
  header.append(
    element("div", "brand", translator.text(workspaceRole ? "shell.title" : "app.title")),
    button(
      translator.text("action.stop"),
      async () => {
        if (
          templateEditor.dirty &&
          !(await confirmDialog(translator, "template.unsavedTitle", "template.unsavedBody"))
        )
          return;
        if (await confirmDialog(translator, "dialog.stopTitle", "dialog.stopBody")) {
          try {
            await api("/api/shutdown", {});
            musicUI.clear();
            notify("status.offline");
            clearTimeout(healthTimer);
            chatUI.clear();
            diceUI.clear();
            sceneUI.session.observe(null);
            lifetime.abort();
          } catch (error) {
            showError(error);
          }
        }
      },
      "quiet",
    ),
  );
  notification = element("p", "notification", translator.text("status.ready"));
  notification.setAttribute("role", "status");
  frame.append(header);
  if (room.role)
    header.append(
      button(translator.text(room.role === "gm" ? "room.close" : "room.leave"), async () => {
        if (
          await confirmDialog(
            translator,
            "room.leaveTitle",
            room.role === "gm" ? "room.closeBody" : "room.leaveBody",
          )
        ) {
          try {
            const result = await api("/api/room/close", {});
            entered = false;
            roomUI.mode = null;
            updateRoom(result.room);
            render();
          } catch (error) {
            showError(error);
          } // error leaves the active room UI intact.
        }
      }),
    );
  if (templateEditor.active) {
    const footer = element("footer", "footer"); // Same single language control as other pages.
    footer.append(notification, languageControl());
    frame.append(templateEditor.view(), footer);
  } else if (workspaceRole) frame.append(workspace());
  else if (
    roomUI.mode ||
    room.phase === "hosting" ||
    ["creating", "joining"].includes(room.phase)
  ) {
    if (!roomUI.mode) roomUI.mode = room.phase === "joining" ? "join" : "host";
    const footer = element("footer", "footer"); // Forms keep the same single language entry.
    footer.append(notification, languageControl());
    frame.append(roomUI.view(room), footer);
  } else {
    frame.classList.add("home-frame"); // Reserve space for the entry buttons even with long shell labels.
    const home = element("section", "home"); // Scrolls internally when language grows.
    // Keep the localized description with the startup title as plain, non-interactive text.
    home.append(
      element("h1", "", translator.text("app.title")),
      element("p", "home-subtitle muted", translator.text("home.subtitle")),
    );
    const choices = element("div", "choices"); // Equal-emphasis GM/PL entrances.
    // role is a form choice; actual authority is established by the core.
    for (const role of ["host", "join"]) {
      choices.append(
        button(translator.text(`menu.${role}`), () => roomUI.open(role), "choice primary"),
      );
    }
    home.append(
      choices,
      button(translator.text("menu.editor"), () => void templateEditor.open()),
    );
    const footer = element("footer", "footer"); // Startup status and lower-right controls.
    const footerDetails = element("div", "home-footer-details"); // Keep the local version below the language picker.
    footerDetails.append(languageControl(), element("p", "app-version muted", appVersion));
    footer.append(notification, footerDetails);
    frame.append(home, footer);
  }
  if (room.role) diceUI.animation.mount(frame); // Reparent the room popup across translations without losing its GPU or hold; tabs never detach it.
  if (room.role) cardsUI.mount(frame);
  root.replaceChildren(frame);
  if (room.role) diceUI.animation.attached(); // The new shell must be connected before clamping the dice popup.
  if (room.role) cardsUI.attached(); // Restore room-card scroll only after the new shell has a measurable layout.
  sceneUI.refresh(true); // Attach/reparent the live viewport after language or workspace render, preserving its camera/GPU ownership.
  preservePanelSizes(); // One batch preserves original outer geometry after every current scene/control has attached.
  if (room.warning) notify(`error.${room.warning}`);
  else if (room.error && !roomUI.mode) notify(room.error.textId, room.error.params);
  else if (
    room.network?.cleanup === "failed" ||
    ["cleanup_failed", "cleanup_unknown"].includes(room.network?.firewall)
  )
    notify("network.residue");
}

try {
  const capability = location.hash.slice(1); // Bootstrap secret exists only in launcher URL and transient memory.
  history.replaceState(null, "", location.pathname); // Remove secret from history before network requests.
  if (capability) await api("/api/bootstrap", { token: capability });
  const state = await api("/api/state"); // Actual readiness, not static success text.
  appVersion = state.appVersion;
  settings = state.settings;
  diceUI.loadPositions(settings.dicePopupPositions); // Bootstrap the page cache from this core's personal settings only.
  catalog = state.catalog;
  translator = new Translator(catalog, settings.language);
  updateRoom(state.room);
  render();
  /** One request at a time; identical public metadata returns 304 without resending 500 messages. */
  async function pollRoom() {
    try {
      const response = await fetch("/api/room/state", {
        headers: { "X-TRPG-Request": "1", ...(roomTag ? { "If-None-Match": roomTag } : {}) },
        signal: lifetime.signal,
        cache: "no-store",
      }); // Same local authorization as all APIs; no extra room connection.
      if (response.status !== 304) {
        const result = await response.json(); // Updated full bounded state only when the metadata cursor changes.
        if (!response.ok) throw result.error;
        updateRoom(result.room);
      }
      roomTag = response.headers.get("etag");
      healthTimer = setTimeout(pollRoom, HEALTH_INTERVAL_MS);
    } catch (error) {
      chatUI.clear();
      diceUI.clear();
      cardsUI.clear();
      sceneUI.session.observe(null);
      room = { phase: "failed", role: null, snapshot: null };
      workspaceRole = null;
      if (!lifetime.signal.aborted) render();
      showError(error);
    }
  }
  healthTimer = setTimeout(pollRoom, HEALTH_INTERVAL_MS);
} catch (error) {
  // Public catalog contains only system strings, so authorization failures can still be localized.
  try {
    const response = await fetch("/catalog.json", { cache: "no-store" }); // Same source as core and launcher.
    const fallback = new Translator(await response.json()); // Default locale before session access.
    root.textContent = fallback.text(error?.textId ?? "status.offline");
  } catch {
    root.textContent = `⟦${error?.textId ?? "status.offline"}⟧`;
  }
}
window.addEventListener("pagehide", () => {
  musicUI.clear();
  objectsUI.clear();
  cardsUI.clear();
  templateEditor.dispose();
  clearTimeout(healthTimer);
  lifetime.abort();
  chatUI.clear();
  diceUI.clear();
  sceneUI.session.observe(null);
});
window.addEventListener("beforeunload", (event) => {
  // event invokes the browser's native unsaved-draft warning on refresh/close; internal navigation uses the shared dialog.
  if (templateEditor.dirty || templateEditor.busy) {
    event.preventDefault();
    event.returnValue = "";
  }
});

window.addEventListener("resize", preservePanelSizes, { signal: lifetime.signal }); // Re-measure outer geometry only on real viewport changes.
