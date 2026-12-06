import { element, button, panel } from "/components.mjs";
import { CHAT, validateChatText } from "/chat.mjs";
import { LIMITS, ENGINE } from "/limits.mjs";

/** A page-memory composer. Rebuilds for language changes preserve draft and uncertain command identity. */
export class ChatUI {
  /** @param {object} hooks Shared api/text/room/update hooks from the shell. */
  constructor(hooks) {
    this.hooks = hooks; // Single catalog and authenticated local API.
    this.clear();
  }
  /** Cancel local pending fetch, discard old-world text and detach DOM references. */
  clear() {
    this.controller?.abort();
    this.list?.replaceChildren();
    if (this.input) this.input.value = "";
    this.list = null; // Drop retained text nodes even before a replacement workspace mounts.
    this.form = null; // Release handlers and controls from the previous world.
    this.input = null;
    this.send = null;
    this.status = null; // No detached DOM reference may keep old chat text alive.
    this.controller = new AbortController(); // Canceled on leave, reset, core failure or pagehide.
    this.draft = ""; // Never saved in browser storage.
    this.pending = null; // Exact command kept after unknown outcome, to prevent accidental duplicate sends.
    this.busy = false; // At most one chat HTTP request from this composer.
    this.notice = null; // Stable text ID with optional safe capacity interpolation.
    this.region = null; // DOM references belong to the current workspace mount.
    this.visibleRevision = null; // Avoid rebuilding historical text on ordinary roster polls.
  }
  /** @returns {HTMLElement} Bottom chat panel; no popup or scene dependency. */
  view() {
    this.region = panel(this.hooks.text("shell.chat"));
    this.region.id = "chat-region";
    this.list = element("div", "chat-history"); // Bounded text nodes owned only by this view.
    this.list.tabIndex = 0; // Keyboard users can scroll history independently of the composer.
    this.list.setAttribute("role", "log");
    this.list.setAttribute("aria-label", this.hooks.text("shell.chat"));
    this.list.setAttribute("aria-live", "polite");
    this.form = element("form", "chat-compose"); // Native keyboard submission; Enter submits, Shift+Enter inserts newline.
    this.input = element("textarea", "chat-input"); // No maxlength: HTML counts UTF-16 and would truncate valid emoji.
    this.input.rows = 1; // Compact composer; overflow scrolls within the field.
    this.input.value = this.draft;
    this.input.autocomplete = "off";
    this.input.setAttribute("aria-label", this.hooks.text("chat.input"));
    this.input.placeholder = this.hooks.text("chat.placeholder", {
      maximum: LIMITS.chatCharacters,
    });
    this.input.addEventListener("input", () => {
      this.draft = this.input.value;
      this.notice = null;
      this.refresh();
    });
    this.form.addEventListener("keydown", (event) => {
      // event must not reach present or future scene keyboard handlers. IME composition never submits.
      event.stopPropagation();
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        this.form.requestSubmit();
      }
    });
    this.form.addEventListener("keyup", (event) => event.stopPropagation()); // event remains local to text entry.
    this.send = button(this.hooks.text("chat.send"), () => {}, "primary"); // Native submit invokes only the form handler.
    this.send.type = "submit";
    this.status = element("p", "chat-status muted"); // Inline failure and count remain visible after shell tab changes.
    this.status.setAttribute("role", "status");
    this.form.append(this.input, this.send);
    this.form.addEventListener("submit", (event) => {
      // event is an explicit user send; no optimistic message is added to history.
      event.preventDefault();
      void this.submit();
    });
    this.region.append(this.list, this.form, this.status);
    this.visibleRevision = null;
    this.refresh();
    const mountedList = this.list; // Initial measurements require attachment; language re-renders open at the latest retained message.
    requestAnimationFrame(() => {
      if (this.list === mountedList && mountedList.isConnected)
        mountedList.scrollTop = mountedList.scrollHeight;
    });
    return this.region;
  }
  /** Poll updates only authoritative history; local input/focus/scroll survive scene/system changes. */
  refresh() {
    if (!this.region) return;
    const room = this.hooks.room(); // Actual core connection state, never a route-selected preview role.
    const history = room.snapshot?.projection.histories.chat; // Validated by the core before reaching the browser.
    const connected = Boolean(room.role && history && !room.synchronizing); // Scene loading is deliberately irrelevant.
    if ((history?.revision ?? null) !== this.visibleRevision) {
      const follow =
        this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight <=
        CHAT.scrollTolerance; // Keep the reader's position while inspecting older text.
      const previousScroll = this.list.scrollTop; // Historical scroll offset before appending or eviction.
      this.list.replaceChildren();
      for (const entry of history?.entries ?? []) {
        // entry retains the original sender ID/name even after that connection leaves or rejoins.
        const row = element("p", "chat-message"); // textContent is the only insertion path, including injection-shaped strings.
        row.dataset.messageId = entry.messageId;
        row.append(
          element("strong", "chat-sender", `${entry.senderName} · ${entry.senderId}`),
          element("span", "chat-text", entry.text),
        );
        this.list.append(row);
      }
      this.list.scrollTop = follow ? this.list.scrollHeight : previousScroll;
      this.visibleRevision = history?.revision ?? null;
    }
    this.input.disabled = !connected || this.busy;
    this.input.readOnly = Boolean(this.pending); // Unknown outcome must be resolved using the same command before sending new text.
    this.send.disabled = !connected || this.busy;
    this.send.textContent = this.hooks.text(
      this.busy ? "chat.sending" : this.pending ? "chat.retry" : "chat.send",
    );
    this.status.textContent = this.hooks.text(
      this.notice ?? (!connected ? "chat.disconnected" : this.draft ? "chat.count" : "chat.empty"),
      {
        count: Array.from(this.draft).length,
        maximum: LIMITS.chatCharacters,
        retained: LIMITS.chatHistory,
      },
    );
  }
  /** Validate locally, then await GM receipt. Failed or unknown outcomes keep text; no blind retry with a new ID. */
  async submit() {
    const room = this.hooks.room(); // Capture world/window before any asynchronous work.
    if (this.busy || !room.snapshot || room.synchronizing || !room.role) return;
    try {
      validateChatText(this.draft);
    } catch (error) {
      // error contains no input text; explicit limits use catalog interpolation.
      this.notice = error.code === "CAPACITY" ? "chat.tooLong" : "chat.invalid";
      this.refresh();
      return;
    }
    const controller = this.controller; // Old-world callbacks cannot change a new composer.
    this.pending ??= {
      windowId: room.snapshot.windowId,
      command: {
        protocolVersion: ENGINE.protocolVersion,
        commandId: crypto.randomUUID(),
        worldId: room.snapshot.projection.worldId,
        generation: room.snapshot.projection.generation,
        entityId: room.snapshot.projection.worldId,
        revision: "1",
        kind: "chat.send",
        payload: { text: this.draft },
      },
    };
    this.busy = true;
    this.refresh();
    try {
      try {
        await this.hooks.api("/api/room/command", this.pending, controller.signal);
      } catch (error) {
        // error is confirmed-not-committed only for DEDUP_FULL. Other uncertain outcomes retain exact identity.
        if (error.code !== "DEDUP_FULL" || controller.signal.aborted) throw error;
        this.pending.windowId = (
          await this.hooks.api(
            "/api/room/window",
            { windowId: this.pending.windowId },
            controller.signal,
          )
        ).windowId;
        await this.hooks.api("/api/room/command", this.pending, controller.signal);
      }
      if (controller.signal.aborted) return;
      this.pending = null;
      this.draft = "";
      this.input.value = "";
      this.notice = "chat.sent";
      this.hooks.update(
        (await this.hooks.api("/api/room/state", undefined, controller.signal)).room,
      );
    } catch (error) {
      // error is sanitized; disconnect/reset will clear through the shell's lifecycle update.
      if (controller.signal.aborted) return;
      if (
        [
          "INVALID",
          "CAPACITY",
          "FORBIDDEN",
          "AUTH",
          "STALE",
          "CHAT_RATE",
          "CONFLICT",
          "DEDUP_FULL",
          "BUSY",
          "DISCONNECTED",
        ].includes(error.code)
      )
        this.pending = null;
      this.notice = this.pending ? "chat.uncertain" : (error.textId ?? "status.offline");
    } finally {
      if (!controller.signal.aborted) {
        this.busy = false;
        this.refresh();
      }
    }
  }
}
