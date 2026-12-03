"use client";
import React, { useEffect, useMemo, useState } from "react";
import { Button } from "@/app/button";
import { highlightedLines, languageFor, plainLines } from "@/app/file-highlight";
import { loadHighlighter, type Highlight } from "@/app/file-highlighter";
import { CodeThemeToggle } from "@/app/code-theme-toggle";
import { FileLines } from "@/app/file-text";
import { useCodeTheme, type CodeTheme } from "@/app/use-code-theme";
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

// The rows of a text, highlighted once the highlighter has loaded and the file's name has a grammar.
function useRows(path: string, text: string, highlight: Highlight | null) {
  const language = highlight ? languageFor(path) : null;
  const lines = useMemo(
    () =>
      highlight && language ? highlightedLines(text, highlight(language, text)) : plainLines(text),
    [highlight, language, text],
  );
  return { lines, language: language ?? "plain" };
}

function Content({
  file,
  path,
  highlight,
  theme,
  onTheme,
}: {
  file: FileRead;
  path: string;
  highlight: Highlight | null;
  theme: CodeTheme;
  onTheme: (theme: CodeTheme) => void;
}) {
  const kind = contentKind(file);
  const { lines, language } = useRows(path, file.content ?? "", highlight);
  return (
    <div
      className="file-content"
      data-testid="file-content"
      data-state={kind}
      data-language={language}
      data-code-theme={theme}
    >
      {kind === "binary" ? (
        <p>Binary file, {formatSize(file.size)}. It can’t be shown here.</p>
      ) : (
        <>
          <div className="code-theme-corner">
            <CodeThemeToggle theme={theme} onChange={onTheme} />
          </div>
          <FileLines lines={lines} language={language} />
        </>
      )}
    </div>
  );
}

function Body({
  sheet,
  files,
  highlight,
  theme,
  onTheme,
}: {
  sheet: SheetState;
  files: RunFilesModel;
  highlight: Highlight | null;
  theme: CodeTheme;
  onTheme: (theme: CodeTheme) => void;
}) {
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
  return (
    <Content
      file={read.file}
      path={sheet.path}
      highlight={highlight}
      theme={theme}
      onTheme={onTheme}
    />
  );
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
            <Button
              type="button"
              className="link"
              busy={files.refreshing}
              keepFocus
              onClick={() => void files.refresh()}
              data-testid="file-reload"
            >
              Reload
            </Button>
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
        <Button type="button" onClick={files.edit} data-testid="file-edit">
          Edit
        </Button>
      )}
      {editing && (
        <>
          <Button
            type="button"
            className="primary"
            busy={sheet.save.status === "saving"}
            keepFocus
            onClick={() => void files.save()}
            data-testid="file-save"
          >
            Save
          </Button>
          <Button type="button" onClick={files.stopEdit}>
            Cancel
          </Button>
        </>
      )}
      {!editing && (
        <Button
          type="button"
          busy={files.refreshing}
          keepFocus
          onClick={() => void files.refresh()}
          data-testid="file-refresh"
        >
          Refresh
        </Button>
      )}
      <Button type="button" onClick={files.close} data-testid="file-sheet-close">
        Close
      </Button>
    </>
  );
}

// The highlighter, loaded the first time a sheet opens. Until then, and if it fails to load, text
// shows plain.
function useHighlighter(wanted: boolean) {
  const [highlight, setHighlight] = useState<Highlight | null>(null);
  useEffect(() => {
    if (!wanted || highlight) return;
    let current = true;
    loadHighlighter().then(
      (loaded) => current && setHighlight(() => loaded),
      () => {
        // The text stays plain, and the next sheet tries again.
      },
    );
    return () => {
      current = false;
    };
  }, [wanted, highlight]);
  return highlight;
}

// One file over the sessions: its path, size and time of change, and its text with line numbers.
// It stays in the page while closed, so it can slide away, and takes nothing from the keyboard.
export function FileSheet({ files, modifiedAt }: { files: RunFilesModel; modifiedAt?: string }) {
  const { sheet } = files;
  const highlight = useHighlighter(!!sheet);
  const [theme, chooseTheme] = useCodeTheme();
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
      <div className="file-sheet-body" data-testid="file-sheet-body">
        <Body
          sheet={sheet}
          files={files}
          highlight={highlight}
          theme={theme}
          onTheme={chooseTheme}
        />
      </div>
      <Notes sheet={sheet} files={files} />
    </section>
  );
}
