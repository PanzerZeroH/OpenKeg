import { element, button, disclosure, visibleImageScanWarnings } from "/components.mjs";
import { LIMITS } from "/limits.mjs";

/** @param {ArrayBuffer} bytes Explicit user-selected image bytes. */
async function hashBytes(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)); // Whole-original identity sent with the compact command.
  return `sha256:${Array.from(digest, (part) => part.toString(16).padStart(2, "0")).join("")}`; // part is one digest byte, two hex digits by definition.
}
/** @param {ArrayBuffer} bytes At most the original image limit; bounded slices avoid argument-stack overflow. */
function base64(bytes) {
  const source = new Uint8Array(bytes); // No browser persistence or Object URL.
  let text = ""; // Bounded local HTTP body; room transfer uses raw binary instead.
  const chunkBytes = 32000; // Conservative JS argument-count bound for portable native browsers, in bytes.
  for (let offset = 0; offset < source.length; offset += chunkBytes)
    text += String.fromCharCode(...source.subarray(offset, offset + chunkBytes)); // offset indexes current original data.
  return btoa(text);
}

/** @param {object} view Floating card owner. @param {Function} operation Cancellable explicit user operation. */
async function perform(view, operation) {
  if (!view.meta?.editable || view.contentBusy || view.busy) return;
  const controller = (view.contentController ??= new AbortController()); // Permission/reset/close cancels uploads; an unrelated field revision does not.
  view.contentBusy = true;
  view.contentNotice = null;
  view.render();
  try {
    const result = await operation(controller.signal); // Compact receipt contains the stable optional image-failure warning.
    if (controller.signal.aborted || view.closed || view.contentController !== controller) return;
    if (result?.result?.imageError)
      view.contentNotice = {
        textId: "card.partialImage",
        imageError: result.result.imageError, // Keep IDs/params so changing language also translates the nested reason.
      };
    else if (result) view.contentNotice = { textId: "card.contentApplied" };
    view.contentPending = null;
    await view.owner.update();
  } catch (error) {
    if (controller.signal.aborted || view.closed) return;
    if (
      !["NETWORK", "SYNC", "TIMEOUT", "DISCONNECTED"].includes(error.code) &&
      error.name !== "TypeError"
    )
      view.contentPending = null;
    view.contentNotice = error;
    view.owner.hooks.error(error);
  } finally {
    if (view.contentController === controller) {
      view.contentBusy = false;
      if (!view.closed) view.render();
    } // A cancelled older operation cannot clear the busy state or UI of a newer operation.
  }
}

/** @param {object} view Current editable card. @param {string} route Content endpoint. @param {object} input Immutable original operation. @param {AbortSignal} signal Lifetime. */
async function submit(view, route, input, signal) {
  view.contentPending = { route, input }; // Uncertain outcomes retry this exact command ID/hash, never generate another mutation.
  return view.owner.hooks.api(route, input, signal);
}

/** @param {object} view Current card. @param {string} kind files/images. */
async function choose(view, kind) {
  await perform(view, async (signal) => {
    const result = await view.owner.hooks.api(`/api/cards/${kind}`, undefined, signal); // Own UserData enumeration, GM-only images.
    if (signal.aborted || !view.meta.editable) return;
    view.contentChoices = { kind, entries: result.entries, warnings: result.warnings ?? [] }; // Transient local selection; no source path reaches GM.
  }); // signal/result remain scoped to this view lifetime.
}

/** @param {object} view Current owner. @param {HTMLElement} region Dedicated local content-controls region before the name field. */
export function renderCardContent(view, region = view.body) {
  if (view.contentNotice)
    region.append(
      element(
        "p",
        "notification card-content-notice",
        view.text(
          view.contentNotice.textId ?? "error.NETWORK",
          view.contentNotice.imageError
            ? {
                reason: view.text(
                  view.contentNotice.imageError.textId,
                  view.contentNotice.imageError.params,
                ),
              }
            : view.contentNotice.params,
        ),
      ),
    );
  if (view.contentNotice?.imageError)
    region.append(
      disclosure(
        view.text("help.details"),
        element(
          "p",
          "",
          view.text("card.imageFailureDetails", {
            reason: view.text(
              view.contentNotice.imageError.textId,
              view.contentNotice.imageError.params,
            ),
          }),
        ),
      ),
    ); // Partial success stays explicit; the potentially long failure reason is available on demand.
  if (!view.meta.editable) return;
  const actions = element("div", "card-content-actions"); // Automatic wrapping accommodates expanded translations.
  actions.append(button(view.text("card.importData"), () => void choose(view, "files")));
  actions.append(element("p", "muted", view.text("card.importHelp")));
  if (view.owner.hooks.room().role === "gm")
    actions.append(button(view.text("card.chooseImage"), () => void choose(view, "images")));
  else {
    const label = element("label", "room-field", view.text("card.uploadImage")); // Native picker chooses a local original; accept is only a UI hint.
    const picker = element("input");
    picker.type = "file";
    picker.accept = ".png,.jpg,.jpeg,.webp";
    picker.dataset.cardUpload = "true";
    picker.addEventListener("change", () => {
      const file = picker.files[0]; // Explicit local selection, never a remote path.
      if (!file) return;
      void perform(view, async (signal) => {
        if (file.size <= 0 || file.size > LIMITS.tokenOriginalBytes)
          throw { code: "IMAGE_LIMIT", textId: "error.IMAGE_LIMIT", params: {} };
        const bytes = await file.arrayBuffer(); // Bounded original, released after the local HTTP operation.
        if (signal.aborted) return;
        const hash = await hashBytes(bytes); // Original extension/name does not determine validation or storage path.
        return submit(
          view,
          "/api/cards/replace",
          {
            envelope: view.owner.envelope("card.image", view.cardId, { hash }),
            source: { base64: base64(bytes) },
          },
          signal,
        );
      });
    });
    label.append(picker);
    actions.append(label);
  }
  actions.append(
    button(
      view.text("card.clearImage"),
      () =>
        void perform(view, async (signal) => {
          const hash = await hashBytes(new ArrayBuffer(0)); // Stable explicit null-image command identity.
          return submit(
            view,
            "/api/cards/clear-image",
            { envelope: view.owner.envelope("card.image", view.cardId, { hash }) },
            signal,
          );
        }),
    ),
  );
  if (view.contentPending)
    actions.append(
      button(
        view.text("card.retryCommand"),
        () =>
          void perform(view, (signal) =>
            view.owner.hooks.api(view.contentPending.route, view.contentPending.input, signal),
          ),
      ),
    ); // signal belongs to the retried exact operation.
  if (view.contentChoices) {
    const choices = view.contentChoices; // Stable list while async content operation runs.
    for (const warning of visibleImageScanWarnings(choices.warnings))
      actions.append(
        element(
          "p",
          "notification",
          `${warning.name ?? ""} ${view.text(warning.textId, warning.params)}`,
        ),
      ); // warning is a classified local scan failure, always rendered as text.
    const selector = element("select");
    selector.dataset.cardSource = choices.kind;
    selector.dataset.scrollKey = `content.source.${choices.kind}`;
    selector.setAttribute(
      "aria-label",
      view.text(choices.kind === "files" ? "card.savedFile" : "card.managedImage"),
    );
    for (const entry of choices.entries) {
      const option = element("option", "", entry.name);
      option.value = entry.id;
      selector.append(option);
    } // entry/option expose local names only.
    // An empty validated list has no applicable ID. Keep the diagnostic and cancel action.
    if (choices.entries.length)
      actions.append(
        selector,
        button(
          view.text("action.confirm"),
          () =>
            void perform(view, async (signal) => {
              const selected = choices.entries.find((entry) => entry.id === selector.value); // entry resolves an opaque local selection.
              if (!selected) return;
              view.contentChoices = null;
              if (choices.kind === "images")
                return submit(
                  view,
                  "/api/cards/select-image",
                  {
                    envelope: view.owner.envelope("card.image", view.cardId, {
                      hash: selected.hash,
                    }),
                    id: selected.id,
                  },
                  signal,
                );
              const info = await view.owner.hooks.api(
                "/api/cards/file-info",
                { id: selected.id },
                signal,
              ); // Hash current disk contents, rechecked when actually read.
              return submit(
                view,
                "/api/cards/replace",
                {
                  envelope: view.owner.envelope("card.import", view.cardId, { hash: info.hash }),
                  source: { id: selected.id },
                },
                signal,
              );
            }),
        ),
      );
    actions.append(
      button(view.text("action.cancel"), () => {
        view.contentChoices = null;
        view.render();
      }),
    );
    if (!choices.entries.length)
      actions.append(
        element(
          "p",
          "muted",
          view.text(choices.kind === "files" ? "card.noFileSources" : "card.noImageSources"),
        ),
      );
  }
  if (view.contentBusy) actions.append(element("p", "", view.text("card.transferring")));
  for (const control of actions.querySelectorAll("button,input,select"))
    control.disabled = Boolean(view.contentBusy || view.busy); // control cannot overlap a field receipt or change a pending exact retry.
  if (view.contentBusy) {
    const cancel = button(view.text("action.cancel"), () => {
      view.contentController?.abort();
      view.contentController = null;
      view.contentPending = null;
      view.contentBusy = false;
      view.render();
    }); // The active upload/scan remains cancellable while all other content controls are disabled.
    cancel.dataset.contentCancel = "";
    actions.append(cancel);
  }
  region.append(actions);
}

/** @param {object} view Current card owner. @param {HTMLElement} region Persistent image viewport. Cancellable canvas decode, without browser persistence or Object URLs. */
export function renderCardImage(view, region = element("div", "card-image-preview")) {
  region.replaceChildren(); // Existing region keeps its native scroll owner while the authorized image changes.
  region.classList.remove("missing");
  if (!region.parentNode) view.body.append(region);
  if (!view.data.base.tokenImage) {
    region.textContent = view.text("card.imageNext");
    return;
  }
  const controller = view.controller; // Current card/world/permission lifetime.
  const projection = view.owner.hooks.room().snapshot.projection; // Revision-bound request, not an arbitrary asset or path.
  void (async () => {
    try {
      const response = await fetch("/api/cards/image", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-TRPG-Request": "1" },
        body: JSON.stringify({
          worldId: projection.worldId,
          generation: projection.generation,
          cardId: view.cardId,
          revision: view.meta.revision,
          permissionRevision: view.permissionRevision,
          type: "token",
        }),
        signal: controller.signal,
        cache: "no-store",
      }); // Same authenticated local session; PL core fetches over room TLS.
      if (!response.ok || response.headers.get("content-type") !== "image/png")
        throw { textId: "error.IMAGE_MISSING" };
      const bitmap = await createImageBitmap(await response.blob()); // Native bounded game image; explicitly closed in every outcome.
      try {
        if (controller.signal.aborted || !region.isConnected) return;
        const canvas = element("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.setAttribute("aria-label", view.text("card.image"));
        canvas.getContext("2d").drawImage(bitmap, 0, 0);
        region.replaceChildren(canvas);
      } finally {
        bitmap.close();
      }
    } catch (error) {
      if (!controller.signal.aborted && region.isConnected) {
        region.classList.add("missing");
        region.textContent = view.text(error.textId ?? "error.IMAGE_TRANSFER");
      }
    } // error is translated without rendering foreign text.
  })();
}
