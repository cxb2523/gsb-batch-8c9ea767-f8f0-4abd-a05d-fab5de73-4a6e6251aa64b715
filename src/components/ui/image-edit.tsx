"use client";

import { SlidersHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Control } from "@/components/param-form";
import { Button, Spinner } from "@/components/ui/button";
import { CONTROL_BASE } from "@/components/ui/inputs";
import { Modal } from "@/components/ui/modal";
import { useToolRun } from "@/hooks/use-tool-run";
import { inputMediaUrl, inputRefStatus } from "@/lib/image-refs";
import {
  IMAGE_EDIT_DEFAULTS,
  IMAGE_EDIT_SETTINGS,
} from "@/lib/workflows/image-edit-settings";
import type { ParamValue } from "@/lib/workflows/types";

/** Must match the graph's id in src/lib/workflows/image-edit.ts. */
const WORKFLOW_ID = "image-edit";
/**
 * The edit settings, one set for the whole app: they describe how the model
 * should draw, which is a taste rather than a fact about any one slot.
 */
const SETTINGS_KEY = "sorant-edit-settings";

/**
 * One picture in the slot's chain, as the Edit bar needs it: which reference,
 * whether it is the upload, and whether its file is already known to be gone.
 * Kept apart from the slot's own state so the bar can offer a way out when the
 * picture it meant to edit has gone without reaching into the slot.
 */
export interface EditBarVersion {
  ref: string;
  original: boolean;
  lost?: boolean;
}

/** Why an edit was not started, and what it was going to be. */
interface SourceProblem {
  kind: "missing" | "unknown";
  /** The reference the run would have used — kept so Try again means this edit. */
  source: string;
  instruction: string;
}

/**
 * The stored settings, minus anything no longer declared or no longer the
 * declared type — a renamed control must not send a stale value under an id
 * the graph has stopped reading. Storage can be missing or throw (a private
 * window, blocked site data); the defaults are a complete answer either way.
 */
function loadSettings(): Record<string, ParamValue> {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}");
    const settings = { ...IMAGE_EDIT_DEFAULTS };
    for (const param of IMAGE_EDIT_SETTINGS) {
      const value = raw?.[param.id];
      if (typeof value === typeof param.default) settings[param.id] = value;
    }
    return settings;
  } catch {
    return { ...IMAGE_EDIT_DEFAULTS };
  }
}

function saveSettings(settings: Record<string, ParamValue>) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Kept for this session only. Nothing to tell anyone.
  }
}

/** A reference's filename, for the line that says which picture was edited. */
function refName(ref: string): string {
  return ref.split("/").pop() ?? ref;
}

/**
 * The sentence box under a picture, and the run it starts.
 *
 * An edit is the image-edit graph queued ahead of anything pending, polled
 * like any other run, then copied into ComfyUI's input directory by the same
 * route the clip hand-offs use — so what comes back is a reference a LoadImage
 * node can read, ready to drop into the slot the picture came from.
 *
 * The picture a run is made from is settled — and checked — at the moment the
 * user commits to it, not whenever the run gets built:
 *
 * - **Recorded, not re-read.** `last.source` is the reference the run actually
 *   sent, so Another take repeats that edit rather than whatever the slot
 *   happens to hold later.
 * - **Checked before queuing.** A reference is only a name in ComfyUI's input
 *   directory, and that directory outlives nothing: a cleared input folder or
 *   a rebuilt box leaves a slot pointing at a file that is no longer there.
 *   Queueing against one buys a prompt that fails at LoadImage, half a minute
 *   later and past a queue wait, for nothing. A HEAD first turns that into an
 *   answer here — and nothing is sent when the answer is no.
 * - **Recoverable where it failed.** The bar says the picture is gone and
 *   offers the slot's other versions to edit instead, so the person can carry
 *   on in the same place rather than hunting for the strip below it.
 */
export function ImageEditBar({
  id,
  source,
  versions = [],
  onEdited,
  onPickVersion,
  onBusyChange,
  onClose,
}: {
  id: string;
  /** The reference being edited — whatever the slot holds right now. */
  source: string;
  /**
   * The slot's chain, offered only when the picture meant to be edited has
   * gone: the strip below the bar is the usual way to swap, and this is the
   * same list in the same place the error is.
   */
  versions?: EditBarVersion[];
  /** The edited picture's reference. */
  onEdited: (ref: string) => void;
  /** Use another version of the picture as the slot's value. */
  onPickVersion?: (ref: string) => void;
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [instruction, setInstruction] = useState("");
  /** The last edit that finished, so another take of it is one click. */
  const [last, setLast] = useState<{ source: string; instruction: string } | null>(
    null,
  );
  /**
   * The picture this bar could not use, and the sentence it would have carried.
   * Holding both is what makes Try again the same edit rather than a new one
   * built from whatever the slot moved on to.
   */
  const [problem, setProblem] = useState<SourceProblem | null>(null);
  /** Between pressing Apply and the source check answering. Nothing is queued yet. */
  const [checking, setChecking] = useState(false);
  // Defaults on the first render, stored values straight after: the server
  // render has no storage, and the two must agree for hydration.
  const [settings, setSettings] = useState(IMAGE_EDIT_DEFAULTS);
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => setSettings(loadSettings()), []);
  const tuned = IMAGE_EDIT_SETTINGS.some(
    (param) => settings[param.id] !== param.default,
  );
  const changeSetting = (id: string, value: ParamValue) => {
    setSettings((current) => {
      const next = { ...current, [id]: value };
      saveSettings(next);
      return next;
    });
  };
  const { stage, busy, error, seconds, start, cancel } = useToolRun({
    noun: "edit",
    onDone: (ref) => {
      onEdited(ref);
      setInstruction("");
      setProblem(null);
    },
  });
  // Checking counts as busy: the slot must not let its picture be swapped out
  // from under the reference this bar is about to send.
  useEffect(() => onBusyChange(busy || checking), [busy, checking, onBusyChange]);
  useEffect(() => inputRef.current?.focus(), []);

  /**
   * Ask whether the picture is still there, then run. The answer is asked for
   * before `start`, so a missing file never reaches ComfyUI: `start` is only
   * called on the path where it answered yes.
   */
  const run = async (from: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed || busy || checking) return;
    setProblem(null);
    setChecking(true);
    let status: "ok" | "missing" | "unknown";
    try {
      status = await inputRefStatus(from);
    } catch {
      status = "unknown";
    }
    setChecking(false);
    if (status !== "ok") {
      setProblem({
        kind: status,
        source: from,
        instruction: trimmed,
      });
      return;
    }
    // Recorded here, once the run is really going: this is the reference the
    // params below carry, and what Another take repeats.
    setLast({ source: from, instruction: trimmed });
    await start({
      workflowId: WORKFLOW_ID,
      params: {
        ...settings,
        image: from,
        instruction: trimmed,
        seed: -1,
      },
    });
  };

  /** Forget the failed source when a different picture is put in the slot. */
  useEffect(() => {
    setProblem((current) => (current && current.source !== source ? null : current));
  }, [source]);

  const pickVersion = (version: EditBarVersion) => {
    if (version.lost || version.ref === source) return;
    setProblem(null);
    onPickVersion?.(version.ref);
    // Keep the sentence: the point of swapping is to run it on another picture.
  };

  /**
   * Try again is the same edit, against the slot's current picture. Clearing
   * the failed source only where it is replaced — a newer, different failure
   * must stand — is the effect above.
   */
  const retry = () => {
    const text = problem?.instruction ?? instruction;
    void run(source, text);
  };

  return (
    <div className="flex flex-col gap-2 border-t border-border-default px-3 py-2.5">
      <div className="flex items-center gap-2">
        <input
          ref={inputRef}
          id={id}
          type="text"
          value={instruction}
          maxLength={1000}
          disabled={busy || checking}
          placeholder="What should change? e.g. dress them as a clown"
          aria-label="What should change in this picture"
          onChange={(event) => setInstruction(event.target.value)}
          onKeyDown={(event) => {
            // Enter, not a <form>: this sits inside the param form, and a form
            // cannot nest in another.
            if (event.key === "Enter") {
              event.preventDefault();
              void run(source, instruction);
            } else if (event.key === "Escape" && !busy && !checking) {
              onClose();
            }
          }}
          className={`${CONTROL_BASE} h-8 min-w-0 flex-1 px-2.5 text-[13px]`}
        />
        <Button
          variant="primary"
          size="sm"
          loading={checking}
          disabled={busy || checking || !instruction.trim()}
          onClick={() => void run(source, instruction)}
        >
          Apply
        </Button>
        <Button
          variant="quiet"
          size="sm"
          aria-label={tuned ? "Edit settings (changed)" : "Edit settings"}
          title="Edit settings"
          disabled={busy || checking}
          onClick={() => setSettingsOpen(true)}
          className="relative"
        >
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          {tuned ? (
            <span
              className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-accent"
              aria-hidden="true"
            />
          ) : null}
        </Button>
        <Button
          variant="quiet"
          size="sm"
          aria-label="Close editing"
          title="Close"
          disabled={busy || checking}
          onClick={onClose}
        >
          ✕
        </Button>
      </div>

      {stage === "waiting" || stage === "working" ? (
        <div className="flex items-center gap-2 text-[12px] text-fg-muted">
          <Spinner className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1" aria-live="polite">
            {stage === "waiting"
              ? `Waiting for the video that is rendering to finish — your edit is next. ${seconds}s`
              : `Editing… ${seconds}s — usually under half a minute`}
          </span>
          <Button variant="quiet" size="xs" onClick={() => void cancel()}>
            Cancel
          </Button>
        </div>
      ) : stage === "saving" || stage === "starting" ? (
        <div className="flex items-center gap-2 text-[12px] text-fg-muted">
          <Spinner className="size-3.5 shrink-0" />
          <span>{stage === "saving" ? "Almost done…" : "Starting…"}</span>
        </div>
      ) : checking ? (
        <p className="flex items-center gap-2 text-[12px] text-fg-muted">
          <Spinner className="size-3.5 shrink-0" />
          <span>Checking the picture is still on the ComfyUI server…</span>
        </p>
      ) : problem ? (
        <div
          role="alert"
          className="flex flex-col gap-1.5 rounded-md border border-warning/50
            bg-warning/10 px-2.5 py-2 text-[12px] leading-snug"
        >
          <span className="text-warning">
            {problem.kind === "missing"
              ? "That picture is no longer on the ComfyUI server. Nothing was sent."
              : "Could not check that the picture is still on the ComfyUI server. Nothing was sent."}
          </span>
          {versions.length > 1 ? (
            <span className="text-fg-muted">
              Edit a different version instead:
            </span>
          ) : null}
          {versions.length > 1 ? (
            <div
              className="flex gap-1.5 overflow-x-auto"
              role="group"
              aria-label="Versions to edit from"
            >
              {versions.map((version, index) => {
                const isLost = Boolean(version.lost);
                // As in the strip below: numbered among the edits, not by raw
                // index, so the original not being first does not shift them.
                const before = versions
                  .slice(0, index)
                  .filter((other) => !other.original).length;
                const label = version.original
                  ? "Original"
                  : `Edit ${before + 1}`;
                return (
                  <button
                    key={version.ref}
                    type="button"
                    disabled={isLost}
                    aria-pressed={version.ref === source}
                    aria-label={
                      isLost
                        ? `${label}, no longer on the server`
                        : `Edit from ${label}`
                    }
                    title={isLost ? `${label} — gone` : `Edit from ${label}`}
                    onClick={() => pickVersion(version)}
                    className={`relative size-9 shrink-0 overflow-hidden rounded border
                      transition-colors disabled:opacity-40 ${
                        version.ref === source && !isLost
                          ? "border-accent ring-1 ring-accent/40"
                          : "border-border-default hover:border-border-strong"
                      }`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={inputMediaUrl(version.ref)}
                      alt=""
                      className="size-full object-cover"
                    />
                    {isLost ? (
                      <span className="absolute inset-0 grid place-items-center bg-black/60 text-[9px] text-white">
                        gone
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-fg-subtle">
              “{problem.instruction}”
            </span>
            <Button variant="quiet" size="xs" onClick={retry}>
              Try again
            </Button>
          </div>
        </div>
      ) : error ? (
        <p className="text-[12px] leading-snug text-danger">{error}</p>
      ) : last ? (
        <div className="flex items-center gap-2 text-[12px] text-fg-subtle">
          <span className="min-w-0 flex-1 truncate">
            “{last.instruction}”
            <span className="ml-1.5 font-mono text-[10px] opacity-70">
              {refName(last.source)}
            </span>
          </span>
          <Button
            variant="quiet"
            size="xs"
            title="The same change again, from the same picture, with new noise"
            onClick={() => void run(last.source, last.instruction)}
          >
            Another take
          </Button>
        </div>
      ) : (
        <p className="text-[12px] leading-snug text-fg-subtle">
          Say it plainly — “give him a cowboy hat”, “make the car have wings”.
          Each edit starts from the picture shown.
        </p>
      )}

      <Modal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        title="Edit settings"
        subtitle="How MiniMax H3 Image redraws the picture. Kept for every edit."
        footer={
          <div className="flex items-center justify-between gap-3">
            <Button
              variant="quiet"
              size="sm"
              disabled={!tuned}
              onClick={() => {
                setSettings({ ...IMAGE_EDIT_DEFAULTS });
                saveSettings(IMAGE_EDIT_DEFAULTS);
              }}
            >
              Reset to defaults
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => setSettingsOpen(false)}
            >
              Done
            </Button>
          </div>
        }
      >
        {IMAGE_EDIT_SETTINGS.map((param) => (
          <Control
            key={param.id}
            param={param}
            value={settings[param.id]}
            onChange={changeSetting}
            idPrefix={id}
          />
        ))}
      </Modal>
    </div>
  );
}
