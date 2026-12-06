import { LIMITS } from "/limits.mjs";
import { MUSIC, validateMusicView } from "/music.mjs";
import { MusicPlayer } from "/music-player.mjs";
import { element, button, disclosure } from "/components.mjs";

/** One page-memory music owner survives tab/language/scene changes. Audio never belongs to panel DOM. */
export class MusicUI {
  /** @param {object} options Existing api/room/preferences/saveVolume/text callbacks. */
  constructor(options) {
    this.options = options; // Existing API, room, translator and local-setting callbacks.
    this.identity = null; // Room/world/generation key; excludes scene and system tab.
    this.state = null; // Most recent accepted authority MusicView, or null after leave.
    this.entries = []; // Currently validated local picker entries; never sent to PL.
    this.errors = []; // Sanitized local scan errors with text-only filenames.
    this.selected = ""; // Pending local asset ID; selecting never changes current playback.
    this.loaded = false; // Whether this room UI has completed its initial library refresh.
    this.root = null; // Current music panel DOM; audio lifetime is independent of it.
    this.notice = null; // Current bottom-right autoplay notice DOM.
    this.controller = null; // Current room UI request/poll cancellation owner.
    this.scanController = null; // Exactly one explicit library scan cancellation owner.
    this.timer = null; // Next small metadata poll timer, cleared on leave/reset.
    this.busy = false; // Disables concurrent UI controls until their confirmed outcome.
    this.scanning = false; // Displays progress/cancel while managed validation is running.
    this.error = null; // Stable local request/device failure, never chat or dice history.
    this.volumeError = null; // Current personal-volume save failure, isolated from music/control errors.
    this.volumeDraft = null; // Current input percent, including stationary drag and an unconfirmed save; null means saved preference.
    this.volumeRevision = 0; // Page-local interaction serial; late saves cannot clear a newer preview or a cleared room UI.
    this.volumeSaving = false; // At most one personal-setting write is active across room/tab changes.
    this.volumePending = null; // At most one latest finished slider change waits behind the active write; intermediate intents coalesce.
    this.player = new MusicPlayer(
      {
        open: (input, signal) => options.api("/api/music/open", input, signal), // input/signal bind the finite stream to one playback.
        read: (input, identity, signal) => this.read(input, identity, signal), // input/identity/signal bind short PCM to its core lease.
        release: (streamId) =>
          fetch("/api/music/release", {
            method: "POST",
            headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
            body: JSON.stringify({ streamId }),
            keepalive: true,
          }).catch(() => {}), // streamId cleanup is best effort after a closed/disconnected room; native lifetime/idle cleanup remains authoritative.
      },
      () => this.refresh(),
    );
  }
  /** @param {object} input Stream/offset. @param {object} identity Immutable playback identity. @param {AbortSignal} signal Active player lifetime. */
  async read(input, identity, signal) {
    const response = await fetch("/api/music/chunk", {
      method: "POST",
      headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal,
      cache: "no-store",
    }); // Same local authenticated session; no persistent browser cache.
    if (!response.ok) throw (await response.json()).error;
    const bytes = await response.arrayBuffer(); // Core returns at most one short chunk, never a song body.
    if (
      bytes.byteLength > MUSIC.chunkBytes ||
      bytes.byteLength % MUSIC.frameBytes ||
      response.headers.get("X-Music-Revision") !== identity.revision ||
      response.headers.get("X-Music-Offset") !== String(input.offset)
    )
      throw { textId: "error.INTEGRITY" };
    const digest = await crypto.subtle.digest("SHA-256", bytes); // Verify each segment before handing it to the worklet.
    const hash = `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`; // byte is one digest byte, not media content.
    if (hash !== response.headers.get("X-Music-Hash")) throw { textId: "error.INTEGRITY" };
    return { bytes, ended: response.headers.get("X-Music-Ended") === "true" };
  }
  /** Personal percent displayed and previewed by every refresh path; zero is a valid draft. */
  currentVolume() {
    return this.volumeDraft ?? this.options.preferences()?.volume ?? LIMITS.volumeDefault;
  }
  /** Synchronize the native control, translated number and local gain from one current value.
   * This leaves the current pointer/focus and playback identity intact during polling. */
  syncVolume() {
    const percent = this.currentVolume(); // Draft while editing/saving; otherwise the last confirmed local setting.
    this.player.setVolume(percent);
    const input = this.root?.querySelector("[data-music-volume-input]"); // Current panel only; it may be absent during a tab/language render.
    if (input && Number(input.value) !== percent) input.value = String(percent);
    const output = this.root?.querySelector("[data-music-volume]"); // Text-only, unique-catalog interpolation target.
    if (output) output.textContent = this.options.text("music.volume", { percent });
  }
  /** Serialize/coalesce explicit change commits so responses cannot persist older values after newer ones.
   * A failed current save restores the confirmed preference; a superseded save never overwrites a newer draft.
   * Writes are personal page-lifetime operations: room reset clears preview, not already requested local preferences. */
  async saveVolumes() {
    this.volumeSaving = true;
    try {
      while (this.volumePending) {
        const pending = this.volumePending; // One captured completed change; input may create a newer draft while this awaits disk.
        this.volumePending = null;
        try {
          await this.options.saveVolume(pending.percent);
          if (pending.revision === this.volumeRevision) {
            this.volumeDraft = null;
            this.volumeError = null;
          }
        } catch (error) {
          // error is the stable local atomic-save failure; only the still-current request may roll back its own preview.
          if (pending.revision === this.volumeRevision) {
            this.volumeError = error;
            this.volumeDraft = null;
          }
        }
        this.refresh();
      }
    } finally {
      this.volumeSaving = false;
    }
  }
  /** @param {object} room Actual core room, never a developer preview role. */
  observe(room) {
    if (room.synchronizing && room.role === "pl" && this.identity) {
      this.syncVolume();
      return;
    } // Scene resync preserves room audio; reset cancels at the core and a changed world clears below.
    const identity = room.snapshot
      ? `${room.snapshot.roomId}:${room.snapshot.projection.worldId}:${room.snapshot.projection.generation}`
      : null; // No scene/tab component in the audio lifetime.
    if (identity === this.identity) {
      this.syncVolume();
      return;
    }
    this.clear(!this.identity && Boolean(identity)); // Preserve a context unlocked in the join click until the first room arrives.
    this.identity = identity;
    this.syncVolume();
    if (identity) {
      this.controller = new AbortController();
      void this.poll();
    }
  }
  async poll() {
    const controller = this.controller; // Captured world lifetime prevents late responses from reviving cleared audio.
    if (!controller || controller.signal.aborted) return;
    try {
      const { music } = await this.options.api("/api/music/state", undefined, controller.signal); // Current authority metadata only.
      if (this.controller !== controller) return;
      this.accept(music);
    } catch (error) {
      if (!controller.signal.aborted) {
        this.error = error;
        this.player.stop();
        this.refresh();
      }
    } finally {
      if (this.controller === controller && !controller.signal.aborted)
        this.timer = setTimeout(() => this.poll(), MUSIC.pollMs);
    }
  }
  /** @param {object} music Validated latest view, including an async control response. */
  accept(music) {
    validateMusicView(music);
    const room = this.options.room(); // Actual currently displayed native room.
    const projection = room.snapshot?.projection ?? (room.synchronizing ? this.state : null); // Only an established same-room identity survives snapshot replacement.
    if (
      music.worldId !== projection?.worldId ||
      music.generation !== projection?.generation ||
      (this.state && BigInt(music.revision) < BigInt(this.state.revision))
    )
      return;
    this.state = music;
    this.player.observe(music);
    this.refresh();
  }
  /** Called directly by real user gestures; never grants room control. */
  enable() {
    const identity = this.identity; // Native resume completion belongs only to this current room UI.
    return this.player
      .enable()
      .then((enabled) => {
        if (enabled && this.identity === identity) {
          this.error = null;
          this.refresh();
        }
        return enabled;
      })
      .catch((error) => {
        // enabled is only the native local audio permission result.
        if (this.identity !== identity) return false;
        this.error = { textId: error?.textId ?? "error.MUSIC_AUDIO" };
        this.refresh();
        return false;
      });
  } // error is a native device/module failure, shown only in music UI.
  async scan() {
    if (this.scanning || !this.controller) return;
    this.scanning = true;
    this.error = null;
    this.scanController = new AbortController();
    const controller = this.controller; // Capture room lifetime through every await.
    const scan = this.scanController; // Capture exactly this cancellable scan.
    this.refresh();
    try {
      const result = await this.options.api(
        "/api/music/scan",
        {},
        AbortSignal.any([controller.signal, scan.signal]),
      ); // Explicit refresh owns cancellable native validation.
      if (
        this.controller !== controller ||
        this.scanController !== scan ||
        controller.signal.aborted
      )
        return;
      this.entries = result.entries;
      this.errors = result.errors;
      this.loaded = true;
      if (!this.entries.some((entry) => entry.id === this.selected))
        this.selected = this.entries[0]?.id ?? ""; // entry is a local available track; this only selects pending, never substitutes current playback.
      this.fillPicker();
    } catch (error) {
      if (this.controller === controller && !controller.signal.aborted)
        this.error = scan.signal.aborted ? { textId: "error.CANCELLED" } : error;
    } finally {
      if (this.scanController === scan) {
        this.scanning = false;
        this.scanController = null;
        this.refresh();
      }
    }
  }
  /** @param {string} action Strict control action. @param {object} payload Exact action fields. */
  async control(action, payload = {}) {
    if (this.busy || !this.state || !this.controller) return;
    this.busy = true;
    this.error = null;
    this.refresh();
    const controller = this.controller; // Capture current lifetime; old replies cannot affect a new control.
    const snapshot = this.options.room().snapshot; // Capture one authority world/window; no guessed role or progress.
    const input = {
      windowId: snapshot.windowId,
      commandId: crypto.randomUUID(),
      worldId: this.state.worldId,
      generation: this.state.generation,
      revision: this.state.revision,
      action,
      payload,
    }; // Stable retry identity throughout this operation.
    try {
      let result; // Confirmed authority response, never optimistic playback success.
      try {
        result = await this.options.api("/api/music/control", input, controller.signal);
      } catch (error) {
        if (error.code !== "DEDUP_FULL") throw error;
        input.windowId = (
          await this.options.api(
            "/api/room/window",
            { windowId: input.windowId },
            controller.signal,
          )
        ).windowId;
        result = await this.options.api("/api/music/control", input, controller.signal); // One known-not-applied rollover; unknown outcome never retries with another ID.
      }
      if (this.controller === controller && !controller.signal.aborted) this.accept(result.music);
    } catch (error) {
      if (this.controller === controller && !controller.signal.aborted) this.error = error;
    } finally {
      if (this.controller === controller) {
        this.busy = false;
        this.refresh();
      }
    }
  }
  /** New panel nodes reuse the existing player/selection; no audio resource is created here. */
  panel() {
    const text = this.options.text; // Single catalog callback.
    const root = element("section", "music-panel"); // Independently scrollable left-column content.
    this.root = root;
    root.append(element("h2", "", text("music.title")));
    if (this.options.room().role === "gm") {
      const label = element("label", "field", text("music.pending")); // Pending selection is visibly distinct from current track.
      const select = element("select"); // Native options display untrusted filenames as text only.
      select.dataset.musicSelect = "";
      select.setAttribute("aria-label", text("music.pending"));
      select.addEventListener("change", () => {
        this.selected = select.value;
        this.refresh();
      });
      label.append(select);
      root.append(label);
      const scan = button(text("music.refresh"), () => this.scan()); // Explicit managed-folder rescan, not an arbitrary path picker.
      scan.dataset.musicScan = "";
      const cancel = button(text("action.cancel"), () => this.scanController?.abort()); // Native validation cancellation.
      cancel.dataset.musicCancel = "";
      root.append(scan, cancel);
      const controls = element("div", "actions music-buttons"); // Wrapping action row fits expanded translations.
      for (const action of ["play", "pause", "stop"]) {
        // action is a strict room control identifier.
        const control = button(text(`music.${action}`), () => {
          if (action === "play") void this.enable();
          void this.control(action, action === "play" ? { assetId: this.selected } : {});
        }); // Real click attempts unlock before asynchronous authority work.
        control.dataset.musicAction = action;
        controls.append(control);
      }
      root.append(controls);
      const loopLabel = element("label", "checkline", text("music.loop")); // Checkbox controls only room loop, independent of volume.
      const loop = element("input");
      loop.type = "checkbox";
      loop.dataset.musicLoop = "";
      loop.addEventListener("change", () => this.control("loop", { loop: loop.checked }));
      loopLabel.prepend(loop);
      root.append(loopLabel);
    }
    const current = element("div", "music-current"); // Authoritative current song, never the pending selection.
    current.append(element("p", "", text("music.current")));
    const name = element("strong");
    name.dataset.musicCurrent = "";
    const status = element("p");
    status.dataset.musicStatus = "";
    status.setAttribute("role", "status");
    current.append(name, status);
    if (this.options.room().role === "pl") {
      const loopInfo = element("p"); // Read-only current loop metadata for PL.
      loopInfo.dataset.musicLoopInfo = "";
      current.append(loopInfo);
    }
    root.append(current);
    const volumeLabel = element("label", "field"); // Personal gain is available to both actual roles.
    const volumeText = element("span");
    volumeText.dataset.musicVolume = "";
    const volume = element("input");
    volume.type = "range";
    volume.min = "0";
    volume.max = String(LIMITS.volumeMax);
    volume.step = "1";
    volume.value = String(this.currentVolume());
    volume.dataset.musicVolumeInput = "";
    volume.setAttribute("aria-label", text("music.volumeLabel"));
    volume.addEventListener("input", () => {
      if (this.root !== root || !volume.isConnected) return; // A detached old-world control cannot restore its draft.
      this.volumeRevision++;
      this.volumeDraft = Number(volume.value); // Native integer percent is previewed immediately, not written to disk until change.
      this.syncVolume();
    });
    volume.addEventListener("change", () => {
      if (this.root !== root || !volume.isConnected) return; // Ignore delayed native completion from a replaced panel.
      this.volumePending = { percent: Number(volume.value), revision: this.volumeRevision }; // Keep only the latest completed change while one write is pending.
      if (!this.volumeSaving) void this.saveVolumes();
    });
    volumeLabel.append(volumeText, volume);
    root.append(volumeLabel, element("p", "muted", text("music.volumeHint")));
    const enable = button(text("music.enable"), () => this.enable());
    enable.dataset.musicEnable = "";
    root.append(enable);
    const error = element("div", "music-errors");
    error.dataset.musicErrors = "";
    error.setAttribute("role", "status");
    root.append(error);
    const source = element("p", "muted", text("music.sourceHint")); // Folder instructions appear only for an empty GM library.
    source.dataset.musicSourceHint = "";
    const repair = disclosure(text("help.details"), element("p", "", text("music.indexRepair"))); // Stable node keeps expansion while playback metadata polls.
    repair.dataset.musicIndexHelp = "";
    root.append(source, repair);
    if (this.options.room().role === "pl")
      root.append(element("p", "muted", text("music.remoteHint")));
    else root.append(element("p", "muted", text("music.selectionHint")));
    this.fillPicker();
    this.refresh();
    if (this.options.room().role === "gm" && !this.loaded) void this.scan();
    return root;
  }
  fillPicker() {
    const select = this.root?.querySelector("[data-music-select]"); // Only replace picker options after an explicit scan/panel rebuild.
    if (!select) return;
    select.replaceChildren();
    for (const entry of this.entries) {
      const option = element("option", "", entry.name);
      /* entry/option are safe text-only picker metadata. */ option.value = entry.id;
      select.append(option);
    }
    select.value = this.selected;
  }
  /** @param {Element} host Persistent bottom-right notice region, recreated by language render only. */
  notices(host) {
    this.notice = element("div", "music-notice");
    this.notice.dataset.musicNotice = "";
    host.append(this.notice);
    this.refresh();
  }
  refresh() {
    const text = this.options.text; // Current translator, so language changes do not alter audio.
    if (!this.options.preferences()) return;
    this.syncVolume(); // Polls and device callbacks paint the same draft as native input, never an older saved value.
    const blocked = this.state?.status === "playing" && this.player.status === "blocked"; // Local autoplay failure does not modify room state.
    if (this.notice) {
      this.notice.hidden = !blocked;
      const label = text("music.blocked") + text("music.enable"); // Stable translated notice identity, preserving focus while polling.
      if (!blocked) this.notice.replaceChildren();
      else if (this.notice.dataset.label !== label || !this.notice.childElementCount) {
        this.notice.dataset.label = label;
        this.notice.replaceChildren();
        if (blocked)
          this.notice.append(
            element("p", "", text("music.blocked")),
            button(text("music.enable"), () => this.enable()),
          );
      }
    }
    if (!this.root) return;
    const current = this.root.querySelector("[data-music-current]"); // Current-track text target.
    if (current) current.textContent = this.state?.name ?? text("music.none");
    const status = this.root.querySelector("[data-music-status]"); // Local device status is explicit instead of claiming silent playback succeeded.
    if (status) {
      const value =
        this.state?.status === "playing" ? this.player.status : (this.state?.status ?? "stopped");
      /* value is a closed translated status ID. */ status.textContent = text(
        `music.status.${value}`,
      );
      status.dataset.state = value;
    }
    const loopInfo = this.root.querySelector("[data-music-loop-info]"); // Read-only PL loop state; no playback authority.
    if (loopInfo) loopInfo.textContent = text(this.state?.loop ? "music.loopOn" : "music.loopOff");

    const enable = this.root.querySelector("[data-music-enable]"); // Unlock/retry does not submit any room control.
    if (enable) enable.hidden = !blocked && this.player.status !== "failed";
    const picker = this.root.querySelector("[data-music-select]"); // Control state, preserving focus and selection.
    if (picker) picker.disabled = this.scanning || this.busy;
    for (const control of this.root.querySelectorAll("[data-music-action]"))
      control.disabled =
        this.busy || !this.state || (control.dataset.musicAction === "play" && !this.selected); // control is a native GM-only button.
    const loop = this.root.querySelector("[data-music-loop]"); // Reflect authority after success/failure.
    if (loop) {
      if (!this.busy) loop.checked = this.state?.loop ?? false; // Preserve the user's disabled pending toggle; commit/failure then reflects actual authority.
      loop.disabled = this.busy || !this.state;
    }
    const scan = this.root.querySelector("[data-music-scan]");
    if (scan) scan.disabled = this.scanning; // scan is the refresh button.
    const cancel = this.root.querySelector("[data-music-cancel]");
    if (cancel) cancel.hidden = !this.scanning; // cancel is shown only while native validation is active.
    const errors = this.root.querySelector("[data-music-errors]"); // Local-only errors never enter chat/dice history.
    this.root.querySelector("[data-music-source-hint]").hidden =
      this.options.room().role !== "gm" || !this.loaded || this.entries.length > 0 || this.scanning;
    this.root.querySelector("[data-music-index-help]").hidden =
      this.error?.textId !== "error.MUSIC_INDEX" &&
      !this.errors.some((error) => error.textId === "error.MUSIC_INDEX"); // error identifies one sanitized scan failure.
    if (errors) {
      errors.replaceChildren();
      if (this.scanning) errors.append(element("p", "", text("music.scanning")));
      const currentError = this.error ?? this.volumeError ?? this.player.error; // Include the stable reason for local decode/transport failures.
      if (currentError)
        errors.append(
          element(
            "p",
            "warning",
            text(currentError.textId ?? "error.IO", currentError.params ?? {}),
          ),
        );
      for (const error of this.errors)
        errors.append(
          element("p", "warning", `${error.name}: ${text(error.textId, error.params)}`),
        );
    }
  }
  /** @param {boolean} keepAudio First join may retain the context unlocked by that same user gesture. */
  clear(keepAudio = false) {
    this.volumeError = null;
    this.volumeRevision++; // Discard old-world preview and reject its delayed UI completions; queued explicit personal saves remain ordered.
    this.volumeDraft = null;
    this.controller?.abort();
    this.controller = null;
    this.scanController?.abort();
    this.scanController = null;
    clearTimeout(this.timer);
    this.timer = null;
    if (!keepAudio) this.player.clear();
    this.state = null;
    this.identity = null;
    this.entries = [];
    this.errors = [];
    this.selected = "";
    this.loaded = false;
    this.scanning = false;
    this.busy = false;
    this.error = null;
  }
}
