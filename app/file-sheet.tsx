"use client";
import React from "react";
import { FileLines } from "@/app/file-text";
import { breadcrumbs, formatChanged, formatSize } from "@/app/file-paths";
import {
  CONFLICT_TEXT,
  contentKind,
  DISCARD_TEXT,
  READ_ONLY_TEXT,
  readOnlyReason,
  shownFile,
  type SheetState,
} from "@/app/file-sheet-state";
import type { FileRead } from "@/app/file-api";
import type { RunFilesModel } from "@/app/use-run-files";

const SAVE_TEXT = { saving: "Saving…", saved: "Saved." } as const;

function Crumbs({ path }: { path: string }) {
  const parts = breadcrumbs(path);
  return (
    <nav className="file-crumbs" aria-label="Path">
      {parts.map((part, index) => (
        <React.Fragment key={part.path}>
          <span aria-hidden="true">/</span>
          {index === parts.length - 1 ? <strong>{part.name}</strong> : <span>{part.name}</span>}
        </React.Fragment>
      ))}
    </nav>
  );
}

function Content({ file }: { file: FileRead }) {
  const kind = contentKind(file);
  return (
    <div className="file-content" data-testid="file-content" data-state={kind}>
      {kind === "binary" ? (
        <p>Binary file, {formatSize(file.size)}. It can’t be shown here.</p>
      ) : (
        <FileLines text={file.content ?? ""} />
      )}
    </div>
  );
}

function Body({ sheet, files }: { sheet: SheetState; files: RunFilesModel }) {
  const { read } = sheet;
  if (read.status === "loading") return <p role="status">Loading…</p>;
  if (read.status === "error")
    return (
      <p className="error" role="alert">
        {read.message}
      </p>
    );
  if (sheet.draft !== null)
    return (
      <textarea
        className="file-editor"
        data-testid="file-editor"
        aria-label={`Edit ${sheet.path}`}
        value={sheet.draft}
        spellCheck={false}
        onChange={(event) => files.editTo(event.target.value)}
      />
    );
  return <Content file={read.file} />;
}

// What the player should know under the text: why the file is read-only, how a save went, and a
// warning before unsaved text is thrown away.
function Notes({ sheet, files }: { sheet: SheetState; files: RunFilesModel }) {
  const file = shownFile(sheet);
  const reason = file && readOnlyReason(file);
  const { save } = sheet;
  return (
    <footer className="file-notes">
      {reason && (
        <p data-testid="file-readonly" data-state={reason}>
          {READ_ONLY_TEXT[reason]}
        </p>
      )}
      {save.status !== "idle" && (
        <p
          role={save.status === "saving" || save.status === "saved" ? "status" : "alert"}
          data-testid="file-save-status"
          data-state={save.status}
          className={save.status === "conflict" || save.status === "failed" ? "error" : undefined}
        >
          {save.status === "conflict"
            ? CONFLICT_TEXT
            : save.status === "failed"
              ? save.message
              : SAVE_TEXT[save.status]}
          {save.status === "conflict" && (
            <button
              type="button"
              className="link"
              onClick={files.refresh}
              data-testid="file-reload"
            >
              Reload
            </button>
          )}
        </p>
      )}
      {sheet.warned && <p role="alert">{DISCARD_TEXT}</p>}
    </footer>
  );
}

function Actions({ sheet, files }: { sheet: SheetState; files: RunFilesModel }) {
  const file = shownFile(sheet);
  const editing = sheet.draft !== null;
  return (
    <>
      {file?.editSha256 !== undefined && !editing && (
        <button type="button" onClick={files.edit} data-testid="file-edit">
          Edit
        </button>
      )}
      {editing && (
        <>
          <button
            type="button"
            className="primary"
            disabled={sheet.save.status === "saving"}
            onClick={() => void files.save()}
            data-testid="file-save"
          >
            Save
          </button>
          <button type="button" onClick={files.stopEdit}>
            Cancel
          </button>
        </>
      )}
      {!editing && (
        <button type="button" onClick={files.refresh} data-testid="file-refresh">
          Refresh
        </button>
      )}
      <button type="button" onClick={files.close} data-testid="file-sheet-close">
        Close
      </button>
    </>
  );
}

// One file over the sessions: its path, size and time of change, and its text with line numbers.
// It stays in the page while closed, so it can slide away, and takes nothing from the keyboard.
export function FileSheet({ files, modifiedAt }: { files: RunFilesModel; modifiedAt?: string }) {
  const { sheet } = files;
  if (!sheet) return null;
  const file = shownFile(sheet);
  return (
    <section
      className="file-sheet"
      data-testid="file-sheet"
      data-state={sheet.open ? "open" : "closed"}
      aria-label="File"
      inert={!sheet.open}
    >
      <header className="file-sheet-head">
        <Crumbs path={sheet.path} />
        <span className="file-sheet-meta">
          {file && formatSize(file.size)}
          {file && modifiedAt && `, changed ${formatChanged(modifiedAt)}`}
        </span>
        <Actions sheet={sheet} files={files} />
      </header>
      <div className="file-sheet-body">
        <Body sheet={sheet} files={files} />
      </div>
      <Notes sheet={sheet} files={files} />
    </section>
  );
}
